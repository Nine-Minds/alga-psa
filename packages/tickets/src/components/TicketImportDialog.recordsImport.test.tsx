/**
 * @vitest-environment jsdom
 *
 * The tickets import dialog around a background import: the file and choices it sends, what it asks before it sends
 * them, and what it offers a user who may create less. The shared progress view has its own tests in packages/ui.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITicketImportReferenceData } from '@alga-psa/types';

const actions = vi.hoisted(() => ({ getTicketImportReferenceData: vi.fn(), generateTicketCSVTemplate: vi.fn() }));
const client = vi.hoisted(() => ({
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
}));
vi.mock('../actions/ticketImportActions', () => actions);
vi.mock('../actions/clientLookupActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: any, values?: Record<string, any>) => {
    const options = typeof fallback === 'string' ? { ...values, defaultValue: fallback } : fallback;
    return String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  };
  const formatters = { formatNumber: String };
  return { useTranslation: () => ({ t }), useFormatters: () => formatters };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, onClose, children, footer }: any) => (isOpen ? <div>{children}{footer}<button type="button" id="dialog-x" onClick={onClose} /></div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant: _v, size: _s, ...props }: any) => <button type="button" {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data }: any) => <pre>{data.map((row: any) => (row.errors ?? []).join()).join('\n')}</pre> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ checked, onCheckedChange }: any) => <input type="checkbox" role="switch" checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: () => null }));
vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ name, options, value, onChange }: any) => (
    <div data-testid={name}>{options.map((option: any) => (
      <button key={option.value} type="button" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}</button>
    ))}</div>
  ),
}));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));

import { RecordsImportClientProvider } from '@alga-psa/ui/context/RecordsImportContext';
import TicketImportDialog from './TicketImportDialog';

const BOARD = 'board-1';
const ALL = { clients: true, contacts: true, priorities: true, ticketSettings: true };
const reference = (canCreate = ALL): ITicketImportReferenceData => ({
  boards: [{ board_id: BOARD, board_name: 'Support', is_default: true, priority_type: 'custom' }], users: [], teams: [],
  priorities: [{ priority_id: 'high', priority_name: 'High' }], clients: [{ client_id: 'acme', client_name: 'Acme' }], contacts: [],
  statusesByBoard: { [BOARD]: [{ status_id: 'open', name: 'Open', is_default: true, is_closed: false }] }, categoriesByBoard: { [BOARD]: [] },
  boardLookup: { support: BOARD }, userLookup: {}, teamLookup: {}, priorityLookup: { high: 'high' }, clientLookup: { acme: 'acme' },
  contactLookupByClient: {}, statusLookupByBoard: { [BOARD]: { open: 'open' } }, categoryLookupByBoard: { [BOARD]: {} }, canCreate,
});
const ended = (overrides: object = {}) => ({
  migrationJobId: 'old', recordType: 'tickets', fileName: 'tickets.csv', state: 'completed', existing: 'skip', total: 2, processed: 2, created: 2, updated: 0,
  skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: true, resultsAvailable: false, failureCode: null, createdAt: '', finishedAt: '', ...overrides,
});
const readFile = (file: File) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(file);
});
const bytesOf = (csv: string | Uint8Array) => (typeof csv === 'string' ? new TextEncoder().encode(csv) : csv);
/** The text as Excel saves it in Western Europe. */
const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const click = (id: string) => act(async () => { fireEvent.click(button(id)); });

describe('TicketImportDialog with a background import', () => {
  const onImportComplete = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    actions.getTicketImportReferenceData.mockResolvedValue(reference());
    client.latest.mockResolvedValue(null);
    client.upload.mockResolvedValue({ fileId: 'file-1' });
    client.start.mockResolvedValue({ migrationJobId: 'run-1' });
    client.dismiss.mockResolvedValue(undefined);
  });
  afterEach(() => cleanup());

  /** Chooses a file and stops at the preview. */
  async function preview(csv: string | Uint8Array, name = 'tickets.csv') {
    render(
      <RecordsImportClientProvider client={client}>
        <TicketImportDialog isOpen onClose={onClose} initialBoards={[{ board_id: BOARD, board_name: 'Support', is_default: true }] as never} onImportComplete={onImportComplete} />
      </RecordsImportClientProvider>,
    );
    await waitFor(() => expect(button('ticket-csv-upload')).toBeEnabled());
    await act(async () => { fireEvent.change(button('ticket-csv-upload'), { target: { files: [{ name, arrayBuffer: async () => bytesOf(csv).buffer }] } }); });
    await click('board-next-btn');
    await click('mapping-preview-btn');
    await waitFor(() => expect(button('preview-next-btn')).toBeInTheDocument());
  }
  const uploaded = async () => (await readFile(client.upload.mock.calls[0][0] as File)).split('\r\n').slice(0, -1);
  const offered = (name: string) => within(screen.getByTestId(name)).getAllByRole('button').map((option) => option.textContent);
  const chosen = (name: string) => within(screen.getByTestId(name)).getByRole('button', { pressed: true }).textContent;

  it('recognizes the column names of a German file', async () => {
    await preview(windows1252('Betreff;Beschreibung;Kunde;Priorität;Status\nDrucker;Papierstau;Acme;High;Open\n'));
    await click('preview-next-btn');
    expect(await uploaded()).toEqual([
      '"title","description","client","client_id","status_id","priority_id","__row"',
      '"Drucker","Papierstau","Acme","acme","open","high","2"',
    ]);
  });

  it('sends the resolved rows with the names to create, and shows the progress at once', async () => {
    await preview('title,client,status,notes\nPrinter,Acme,Open,\nServer,Acme,Waiting,"Big, loud"\n');
    await click('preview-next-btn');
    expect(chosen('status-Waiting')).toBe('Create new');
    await click('resolve-import-btn');

    expect(client.upload).toHaveBeenCalledWith(expect.any(File), 'tickets', expect.any(Function));
    expect(await uploaded()).toEqual([
      '"title","description","client","client_id","status_id","new_status","__row"',
      '"Printer",,"Acme","acme","open",,"2"',
      '"Server","Big, loud","Acme","acme",,"Waiting","3"',
    ]);
    expect(client.start).toHaveBeenCalledWith({
      recordType: 'tickets', fileId: 'file-1', fileName: 'tickets.csv', existing: 'skip',
      options: { boardId: BOARD, create: { statuses: ['Waiting'], priorities: [], categories: [] } },
    });
    expect(document.getElementById('tickets-import-progress')).toBeInTheDocument();
    expect(onImportComplete).not.toHaveBeenCalled();
    await click('tickets-import-close-btn');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays where it is when the start is refused, and says why', async () => {
    client.start.mockResolvedValue({ actionError: 'Another import is still running.' });
    await preview('title,client\nPrinter,Acme\n');
    await click('preview-next-btn');
    expect(screen.getByText('Another import is still running.')).toBeInTheDocument();
    expect(button('preview-next-btn')).toBeEnabled();
  });

  it('leaves out invalid rows and rows of skipped clients, and keeps the row numbers', async () => {
    const long = 'x'.repeat(140_000);
    await preview(`title,client,description\nFirst,Acme,\n,Acme,no title\nToo long,Acme,${long}\nSkipped,Nobody,\nLast,Acme,\n`);
    expect(screen.getByText(/too long to import/)).toBeInTheDocument();
    expect(button('preview-next-btn')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('switch')); });
    await click('preview-next-btn');
    await act(async () => { fireEvent.click(within(screen.getByTestId('client-Nobody')).getByText(/^Skip/)); });
    await click('resolve-import-btn');
    expect((await uploaded()).slice(1)).toEqual(['"First","Acme","acme","2"', '"Last","Acme","acme","6"']);
  });

  it('reads a semicolon file from Excel, lists a row with the wrong number of columns, and keeps the row numbers', async () => {
    await preview(windows1252('title;client;due_date\nDrucker für Büro;Acme;03.04.2026\nKurz;Acme\n;Acme;\nLetztes;Acme;\n'));
    expect(screen.getByText(/Row 3 has the wrong number of columns: 2 instead of 3/)).toBeInTheDocument();
    expect(button('preview-next-btn')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('switch')); });
    await click('preview-next-btn');
    expect(await uploaded()).toEqual([
      '"title","client","client_id","due_date","__row"',
      `"Drucker für Büro","Acme","acme","${new Date(2026, 3, 3).toISOString()}","2"`,
      '"Letztes","Acme","acme",,"5"',
    ]);
  });

  it('has nothing to import when every row belongs to a skipped client', async () => {
    await preview('title,client\nSkipped,Nobody\n');
    await click('preview-next-btn');
    await act(async () => { fireEvent.click(within(screen.getByTestId('client-Nobody')).getByText(/^Skip/)); });
    expect(button('resolve-import-btn')).toBeDisabled();
  });

  it('offers "Create new" only for what the user may create', async () => {
    actions.getTicketImportReferenceData.mockResolvedValue(reference({ clients: false, contacts: false, priorities: false, ticketSettings: false }));
    await preview('title,client,status,priority,category,contact\nPrinter,New Co,Waiting,Sev1,Tea,Ann\n');
    await click('preview-next-btn');
    const choices = ['client-New Co', 'status-Waiting', 'prio-Sev1', 'cat-Tea', 'contact-ann--new co'];
    for (const name of choices) expect(offered(name)).not.toContain('Create new');
    expect(choices.map(chosen)).toEqual(['Map to existing', 'Use board default', 'Use default', 'Skip (leave uncategorized)', 'Skip (leave blank)']);
    expect(screen.getAllByText('No permission to create')).toHaveLength(5);
    // No client was chosen yet, and dropping the tickets is never the default.
    expect(button('resolve-import-btn')).toBeDisabled();
  });

  it('refuses more than 200 new names of a kind', async () => {
    await preview(`title,client,category\n${Array.from({ length: 201 }, (_, index) => `T,Acme,Category ${index}`).join('\n')}\n`);
    await click('preview-next-btn');
    expect(screen.getByText(/at most 200 new statuses/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox')); // the large import
    expect(button('resolve-import-btn')).toBeDisabled();
    await act(async () => { fireEvent.click(within(screen.getByTestId('cat-Category 7')).getByText(/^Skip/)); });
    expect(button('resolve-import-btn')).toBeEnabled();
  });

  describe('a file like the last one', () => {
    const CSV = 'title,client\nPrinter,Acme\nServer,Acme\n';

    it('is only imported again after a confirmation', async () => {
      client.latest.mockResolvedValue(ended());
      await preview(CSV);
      expect(button('preview-next-btn')).toBeDisabled();
      await click('ticket-import-repeat-confirm');
      expect(button('preview-next-btn')).toBeEnabled();
      await click('preview-next-btn');
      expect(client.start).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another name', {}, 'other.csv'],
      ['another number of rows', { total: 3 }, 'tickets.csv'],
      ['a last import that created nothing', { created: 0, failed: 2 }, 'tickets.csv'],
    ])('needs no confirmation with %s', async (_label, last, name) => {
      client.latest.mockResolvedValue(ended(last));
      await preview(CSV, name);
      expect(document.getElementById('ticket-import-repeat-confirm')).toBeNull();
      expect(button('preview-next-btn')).toBeEnabled();
    });
  });

  it('shows an import that ended while the dialog was closed, and stays open', async () => {
    client.latest.mockResolvedValue(ended({ dismissed: false }));
    render(
      <RecordsImportClientProvider client={client}>
        <TicketImportDialog isOpen onClose={onClose} initialBoards={[]} onImportComplete={onImportComplete} />
      </RecordsImportClientProvider>,
    );
    await waitFor(() => expect(document.getElementById('tickets-import-summary')).toBeInTheDocument());
    expect(onImportComplete).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await click('tickets-import-another-btn');
    expect(button('ticket-csv-upload')).toBeEnabled();
    expect(client.dismiss).toHaveBeenCalledWith('old');
  });
});
