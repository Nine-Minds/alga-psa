/** @vitest-environment jsdom */
/**
 * T015–T018 — the pull screens.
 *
 * Four claims, all of them things a reader of the components cannot check for
 * themselves: the Connect tab appears only for a source that has a puller and
 * renders itself from the descriptors (so adding a source needs no browser
 * change); the credential notice is on screen, not behind a tooltip, and says
 * encrypted rather than hashed; the review step disables Start pull above the
 * conversion limits and states the numbers; and the job page shows the failure
 * with the address it came from and offers Try again. Plus T018: the strings
 * the screens ask for exist in every locale.
 */
import React from 'react';
import { connectWiseRecordTypes, mspManagerRecordTypes } from '@alga-psa/migration-connectors/recordTypeSelection';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import de from '../../../../public/locales/de/msp/settings.json';
import en from '../../../../public/locales/en/msp/settings.json';
import es from '../../../../public/locales/es/msp/settings.json';
import fr from '../../../../public/locales/fr/msp/settings.json';
import itLocale from '../../../../public/locales/it/msp/settings.json';
import nl from '../../../../public/locales/nl/msp/settings.json';
import pl from '../../../../public/locales/pl/msp/settings.json';
import pt from '../../../../public/locales/pt/msp/settings.json';
import sv from '../../../../public/locales/sv/msp/settings.json';
import {
  formatMigrationSince,
  formatMigrationTimestamp,
  isMigrationPullStage,
} from '@/components/settings/migrations/migrationUi';

const mocks = vi.hoisted(() => ({
  locale: 'en',
  translations: {} as Record<string, unknown>,
  capabilities: null as unknown,
  connections: [] as unknown[] | Error,
  jobs: [] as unknown[],
  fetch: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    i18n: { language: mocks.locale },
    t: (key: string, options?: Record<string, unknown>) => {
      const value = key.split('.').reduce<any>((current, part) => current?.[part], mocks.translations[mocks.locale]);
      const text = typeof value === 'string' ? value : (options?.defaultValue as string | undefined) ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  // The title is rendered, because which flow the dialog says it is opening is
  // part of what is under test.
  Dialog: ({ isOpen, title, children }: any) => (isOpen ? <div><h2>{title}</h2>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _variant, size: _size, children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children, ...props }: any) => <label {...props}>{children}</label> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange, label }: any) => (
    <input id={id} type="checkbox" aria-label={label} checked={Boolean(checked)} onChange={(event) => onCheckedChange(event.target.checked)} />
  ),
}));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange, label, disabled }: any) => (
    <label htmlFor={id}>
      <input id={id} type="checkbox" disabled={disabled} checked={Boolean(checked)} onChange={onChange} />
      {label}
    </label>
  ),
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardDescription: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>,
}));
vi.mock('@alga-psa/ui/components/Table', () => ({
  Table: ({ children, ...props }: any) => <table {...props}>{children}</table>,
  TableBody: ({ children }: any) => <tbody>{children}</tbody>,
  TableCell: ({ children }: any) => <td>{children}</td>,
  TableHead: ({ children }: any) => <th>{children}</th>,
  TableHeader: ({ children }: any) => <thead>{children}</thead>,
  TableRow: ({ children, ...props }: any) => <tr {...props}>{children}</tr>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, value, onValueChange, options = [] }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ __esModule: true, default: () => <span>…</span> }));

vi.mock('@/lib/migrations/migrationActions', () => ({
  listMigrationJobs: vi.fn(async () => mocks.jobs),
  getMigrationUploadLimit: vi.fn(async () => ({ maxFileSize: 50 * 1024 * 1024 })),
  getMigrationPullCapabilities: vi.fn(async () => mocks.capabilities),
  listMigrationSourceConnections: vi.fn(async () => {
    if (mocks.connections instanceof Error) throw mocks.connections;
    return mocks.connections;
  }),
  getMigrationJobDetails: vi.fn(async () => null),
}));

vi.mock('@alga-psa/documents/lib/uploadSessionClient', () => ({
  UploadSessionClientError: class extends Error { reason = 'unknown'; details = {}; },
  uploadFileInSession: vi.fn(),
}));

const MSPMANAGER_FIELDS = [
  {
    name: 'baseUrl', kind: 'text' as const, required: false,
    labelKey: 'importExport.migration.pull.fields.mspmanager.baseUrl',
    helpKey: 'importExport.migration.pull.fields.mspmanager.baseUrlHelp',
    defaultValue: 'https://api.mspmanager.com/odata',
  },
  {
    name: 'apiKey', kind: 'secret' as const, required: true,
    labelKey: 'importExport.migration.pull.fields.mspmanager.apiKey',
    helpKey: 'importExport.migration.pull.fields.mspmanager.apiKeyHelp',
    requiredUnless: ['username', 'password'],
  },
  { name: 'username', kind: 'text' as const, required: false, labelKey: 'importExport.migration.pull.fields.mspmanager.username' },
  { name: 'password', kind: 'secret' as const, required: false, labelKey: 'importExport.migration.pull.fields.mspmanager.password' },
];

const capabilities = (overrides: Record<string, unknown> = {}) => ({
  sources: [{
    sourceType: 'mspmanager-odata',
    fields: MSPMANAGER_FIELDS,
    recordTypes: mspManagerRecordTypes,
    options: { since: true, excludeBoards: false },
    needsOutboundAddresses: false,
    feeds: [{ feed: 'Customers', fileName: 'Customers.json' }],
  }],
  outboundAddresses: [],
  allowPrivateAddresses: false,
  ...overrides,
});

beforeEach(() => {
  mocks.locale = 'en';
  mocks.translations = { en, de, es, fr, it: itLocale, nl, pl, pt, sv };
  mocks.capabilities = capabilities();
  mocks.connections = [];
  mocks.jobs = [];
  mocks.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ migrationJobId: 'job-new', state: 'connecting' }) }));
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** Open the dialog the way an operator does, and let its loads settle. */
async function openDialog(): Promise<void> {
  const { default: MigrationJobsHome } = await import('@/components/settings/migrations/MigrationJobsHome');
  await act(async () => { render(<MigrationJobsHome onSelectJob={vi.fn()} />); });
  await act(async () => { fireEvent.click(screen.getByText('Upload package')); });
  // Two awaited loads (the upload limit, then the capabilities and the saved
  // connections) settle on separate ticks.
  for (let tick = 0; tick < 4; tick += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

describe('the Connect tab', () => {
  it('appears for a source with a puller and renders the fields it declares', async () => {
    await openDialog();
    // The source select starts on the generic option, which has no puller, and
    // uploading a package is all the dialog does for it.
    expect(screen.queryByRole('tab', { name: 'Connect' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Upload migration package' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });

    expect(await screen.findByRole('tab', { name: 'Connect' })).toBeInTheDocument();
    // Connecting is the default now, so the dialog is not titled as an upload.
    expect(screen.getByRole('heading', { name: 'Start a migration' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Upload files' })).toBeInTheDocument();
    expect(document.getElementById('amp-record-type-assets')).toBeChecked();
    expect(document.getElementById('amp-record-type-products')).toBeNull();
    fireEvent.click(screen.getByText('Tickets and time entries only'));
    expect(document.getElementById('amp-record-type-assets')).not.toBeChecked();
    expect(document.getElementById('amp-record-type-contracts')).not.toBeChecked();
    // One input per declared field, labelled from the descriptor's own key.
    expect(await screen.findByLabelText(/API address/)).toBeInTheDocument();
    expect(screen.getByLabelText(/API key/)).toBeInTheDocument();
    expect(screen.getByLabelText(/User name/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Password/)).toBeInTheDocument();
    // The base URL arrives with the default the descriptor declares.
    expect(screen.getByLabelText(/API address/)).toHaveValue('https://api.mspmanager.com/odata');
  });

  it.each(['mspmanager-odata', 'connectwise-psa-csv'])('shows upload guidance only for selected %s types', async sourceType => {
    mocks.capabilities = capabilities({ sources: [{ ...capabilities().sources[0], sourceType,
      recordTypes: sourceType === 'mspmanager-odata' ? mspManagerRecordTypes : connectWiseRecordTypes }] });
    await openDialog();
    fireEvent.change(screen.getByLabelText('Import source'), { target: { value: sourceType } });
    const help = () => document.getElementById('amp-record-type-ticket_comments-help')!;
    const omit = en.importExport.migration.selection;
    expect(help()).toHaveTextContent(sourceType === 'connectwise-psa-csv' ? omit.connectWisePullComments : omit.omit.ticket_comments);
    fireEvent.click(screen.getByRole('tab', { name: 'Upload files' }));
    expect(help()).toHaveTextContent(omit.omit.ticket_comments);
    expect(screen.getByText(/Contracts arrive as inactive drafts/)).toHaveTextContent('Attachment metadata');
    fireEvent.click(screen.getByText('Tickets and time entries only'));
    expect(screen.queryByText(/Contracts arrive|Attachment metadata/)).toBeNull();
    expect(screen.getByText(/Map technicians/)).toHaveTextContent(/excluded/);
    fireEvent.click(document.getElementById('amp-record-type-time_entries')!);
    expect(screen.queryByText(/Map technicians/)).toBeNull();
  });

  it('never echoes a secret back, and keeps it out of the markup', async () => {
    await openDialog();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });
    const apiKey = screen.getByLabelText(/API key/) as HTMLInputElement;
    // A secret field is a password field: not readable from the screen, and not
    // restored from a browser's form cache.
    expect(apiKey.type).toBe('password');
    expect(apiKey.autocomplete).toBe('new-password');
    expect(apiKey.value).toBe('');
  });

  it('states where the credentials go, in words, and does not say hashed', async () => {
    await openDialog();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });
    const notice = screen.getByTestId('amp-pull-credential-notice');
    expect(notice).toBeInTheDocument();
    expect(notice.textContent).toMatch(/secret store/i);
    expect(notice.textContent).toMatch(/encrypted/i);
    expect(notice.textContent).toMatch(/until you remove the connection/i);
    // A hash cannot be presented to the source, so the copy must not claim one.
    expect(notice.textContent).not.toMatch(/hash/i);
  });

  it('shows the runner addresses for a source that needs them, or says it cannot', async () => {
    mocks.capabilities = capabilities({
      sources: [{
        sourceType: 'mspmanager-odata',
        fields: MSPMANAGER_FIELDS,
        options: { since: true, excludeBoards: false },
        needsOutboundAddresses: true,
        feeds: [],
      }],
      outboundAddresses: ['203.0.113.9', '198.51.100.4'],
    });
    await openDialog();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });

    const addresses = screen.getByTestId('amp-pull-outbound-addresses');
    expect(addresses.textContent).toContain('203.0.113.9');
    expect(addresses.textContent).toContain('198.51.100.4');
    // Current, not promised (FR34b).
    expect(screen.getByTestId('amp-pull-what-you-need').textContent).toMatch(/can change/i);
  });

  it('says so plainly when no runner has reported an address', async () => {
    mocks.capabilities = capabilities({
      sources: [{
        sourceType: 'mspmanager-odata',
        fields: MSPMANAGER_FIELDS,
        options: { since: true, excludeBoards: false },
        needsOutboundAddresses: true,
        feeds: [],
      }],
      outboundAddresses: [],
    });
    await openDialog();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });
    expect(screen.getByTestId('amp-pull-outbound-addresses-unknown').textContent).toMatch(/has not reported/i);
  });

  it('sends exclusions with the connection before the first source check', async () => {
    await openDialog();
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Import source'), { target: { value: 'mspmanager-odata' } });
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Name for this connection'), { target: { value: 'Northwind' } });
      fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'mspm-key-0123456789' } });
    });
    expect(screen.getByRole('tab', { name: 'Connect' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(document.getElementById('amp-record-type-assets')!);
    fireEvent.click(document.getElementById('amp-record-type-ticket_comments')!);
    await act(async () => { fireEvent.click(screen.getByText('Connect and continue')); });

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/migrations/jobs');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      sourceType: 'mspmanager-odata',
      connectionName: 'Northwind',
      excludeRecordTypes: ['assets', 'ticket_comments'],
      connection: { baseUrl: 'https://api.mspmanager.com/odata', apiKey: 'mspm-key-0123456789' },
    });
    // Files and a connection never travel together (FR20).
    expect(body.fileIds).toBeUndefined();
  });
});

const jobDetails = (overrides: Record<string, unknown> = {}) => ({
  migrationJobId: 'job-1',
  state: 'pull_review',
  failureCode: null,
  sourceFileName: 'MSP-Manager',
  packageId: null,
  sourceSystem: 'MSP Manager',
  producer: null,
  createdAt: '2026-12-11T09:00:00.000Z',
  updatedAt: '2026-12-11T09:00:00.000Z',
  completedAt: null,
  ownerUserId: 'user-1',
  entityCounts: {},
  sourceOrigin: 'pull',
  conversionNotes: [],
  conversionNoteCount: 0,
  failureDiagnostics: [],
  manifest: null,
  configuration: {},
  error: null,
  preflightedAt: null,
  startedAt: null,
  sourceConnectionId: 'conn-1',
  pullOptions: { since: null, excludeBoards: [] },
  pullProgress: {
    phase: 'review',
    feeds: [
      { feed: 'Customers', fileName: 'Customers.json', atSource: 12, selected: 12, received: 0, parts: 0, state: 'pending' },
      { feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 400, selected: 120, received: 0, parts: 0, state: 'pending' },
    ],
    boards: [{ id: 'board-1', name: 'Service', tickets: 300 }],
    limits: { rowsPerEntity: 5_000_000, rowsPerPackage: 20_000_000, breaches: [] },
  },
  sourceFiles: [],
  ...overrides,
});

const renderPanel = async (details: Record<string, unknown>) => {
  const { default: MigrationPullPanel } = await import('@/components/settings/migrations/MigrationPullPanel');
  await act(async () => { render(<MigrationPullPanel details={details as never} onStateChanged={vi.fn()} />); });
};

describe('the review step and the job page', () => {
  it('locks dependencies, restores tickets when needed and submits the preset', async () => {
    const filters = { since: '2026-06-01T12:30:00Z', excludeBoards: ['board-1'] };
    await renderPanel(jobDetails({ recordTypes: connectWiseRecordTypes, sourceType: 'connectwise-psa-csv', pullOptions: filters }));
    expect(document.getElementById('amp-pull-since')).toHaveValue('2026-06-01');
    expect(document.getElementById('amp-record-type-ticket_comments-help')).toHaveTextContent(/ticket descriptions/);
    const box = (type: string) => document.getElementById(`amp-record-type-${type}`)!;
    expect(box('organizations')).toBeDisabled();
    expect(box('tickets')).toBeDisabled();
    for (const type of ['ticket_comments', 'attachments', 'time_entries']) fireEvent.click(box(type));
    expect(box('tickets')).toBeEnabled();
    fireEvent.click(box('tickets'));
    expect(box('tickets')).not.toBeChecked();
    fireEvent.click(box('time_entries'));
    expect(box('tickets')).toBeChecked();
    expect(box('tickets')).toBeDisabled();
    fireEvent.click(screen.getByText('Tickets and time entries only'));
    for (const type of ['tickets', 'ticket_comments', 'time_entries', 'locations', 'contacts']) expect(box(type)).toBeChecked();
    for (const type of ['assets', 'contracts', 'products', 'attachments']) expect(box(type)).not.toBeChecked();
    await act(async () => { fireEvent.click(screen.getByText('Update counts')); });
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    const options = JSON.parse(String(init.body)).pullOptions;
    expect(options).toMatchObject(filters);
    expect(options.excludeRecordTypes.sort()).toEqual(['assets', 'attachments', 'contracts', 'products']);
  });

  it('distinguishes exclusions from zero records', async () => {
    await renderPanel(jobDetails({
      pullOptions: { since: null, excludeBoards: [], excludeRecordTypes: ['assets'] },
      pullProgress: { phase: 'stored', feeds: [
        { feed: 'AssetsView', atSource: 56, selected: null, received: 0, parts: 0, state: 'excluded' },
      ] },
    }));
    expect(screen.getByTestId('amp-pull-feeds')).toHaveTextContent('Excluded by operator');
    expect(screen.getByTestId('amp-pull-options-used')).toHaveTextContent('Assets');
  });

  it('shows a row per feed with what the source holds and what is selected', async () => {
    await renderPanel(jobDetails());
    const table = screen.getByTestId('amp-pull-feeds');
    expect(table.textContent).toContain('Customers');
    expect(table.textContent).toContain('12');
    expect(table.textContent).toContain('400');
    expect(table.textContent).toContain('120');
    // The board choices are offered with their ticket counts.
    expect(screen.getByTestId('amp-pull-boards').textContent).toContain('Service');
    expect(screen.getByTestId('amp-pull-boards').textContent).toContain('300');
  });

  it('disables Start pull above the limits and states the numbers', async () => {
    await renderPanel(jobDetails({
      pullProgress: {
        ...jobDetails().pullProgress,
        limits: {
          rowsPerEntity: 5_000_000,
          rowsPerPackage: 20_000_000,
          breaches: [{ scope: 'entity', feed: 'TicketsView', selected: 6_000_000, limit: 5_000_000 }],
        },
      },
    }));

    expect(screen.getByText('Start copying')).toBeDisabled();
    const warning = screen.getByTestId('amp-pull-over-limit');
    expect(warning.textContent).toContain('TicketsView');
    expect(warning.textContent).toContain('6000000');
    expect(warning.textContent).toContain('5000000');
    expect(warning.textContent).toMatch(/later date/i);
  });

  it('names only the options that can reduce what is over the limit', async () => {
    await renderPanel(jobDetails({
      pullProgress: {
        ...jobDetails().pullProgress,
        // No board choices for this source, so advice about boards would name
        // a control that is not on the page.
        boards: [],
        limits: {
          rowsPerEntity: 5_000_000,
          rowsPerPackage: 20_000_000,
          breaches: [{
            scope: 'entity', feed: 'TicketsView', selected: 6_000_000, limit: 5_000_000,
            basis: 'selected', narrowedBy: ['since', 'excludeBoards'],
          }],
        },
      },
    }));

    const warning = screen.getByTestId('amp-pull-over-limit');
    expect(warning.textContent).toMatch(/later date/i);
    expect(warning.textContent).not.toMatch(/boards/i);
    expect(screen.getByText('Start copying')).toBeDisabled();
  });

  it('says so when no option on the page can bring a feed under the limit', async () => {
    await renderPanel(jobDetails({
      pullProgress: {
        ...jobDetails().pullProgress,
        limits: {
          rowsPerEntity: 5_000_000,
          rowsPerPackage: 20_000_000,
          // Clients always come across in full: no date and no board choice
          // makes this number smaller, so the step must not pretend otherwise.
          breaches: [{
            scope: 'entity', feed: 'Customers', selected: 6_000_000, limit: 5_000_000,
            basis: 'selected', narrowedBy: [],
          }],
        },
      },
    }));

    const warning = screen.getByTestId('amp-pull-over-limit');
    expect(warning.textContent).toMatch(/always come across in full/i);
    expect(warning.textContent).not.toMatch(/choose a later date/i);
    expect(screen.getByText('Start copying')).toBeDisabled();
    // The way out of the step is still offered.
    expect(screen.getByText('Cancel this import')).toBeEnabled();
  });

  it('warns but allows a start when the number over the limit is an upper bound', async () => {
    await renderPanel(jobDetails({
      pullProgress: {
        ...jobDetails().pullProgress,
        limits: {
          rowsPerEntity: 5_000_000,
          rowsPerPackage: 20_000_000,
          breaches: [{
            scope: 'entity', feed: 'TicketsNotes', selected: 6_000_000, limit: 5_000_000,
            basis: 'atSource', narrowedBy: ['since'],
          }],
        },
      },
    }));

    const warning = screen.getByTestId('amp-pull-limit-unknown');
    expect(warning.textContent).toContain('TicketsNotes');
    expect(warning.textContent).toMatch(/only known once the copy runs/i);
    expect(screen.queryByTestId('amp-pull-over-limit')).toBeNull();
    expect(screen.getByText('Start copying')).toBeEnabled();
  });

  it('asks the API to recount when the operator changes the options', async () => {
    await renderPanel(jobDetails());
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Only records changed on or after'), { target: { value: '2026-06-01' } });
    });
    await act(async () => { fireEvent.click(screen.getByText('Update counts')); });

    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/migrations/job-1/pull');
    expect(JSON.parse(String(init.body))).toEqual({
      action: 'recount',
      pullOptions: { since: '2026-06-01', excludeBoards: [], excludeRecordTypes: [] },
    });
  });

  it('names the cause and the address of a failed pull, and offers Try again', async () => {
    await renderPanel(jobDetails({
      state: 'failed',
      failureCode: 'source_unreachable',
      pullProgress: {
        phase: 'failed',
        feeds: [{ feed: 'Customers', fileName: 'Customers.json', atSource: 12, selected: 12, received: 12, parts: 1, state: 'stored' }],
        failedFromAddress: '203.0.113.9',
      },
    }));

    const failure = screen.getByTestId('amp-pull-failure');
    // The code became a sentence; the code itself never reaches the screen.
    expect(failure.textContent).toMatch(/did not answer/i);
    expect(failure.textContent).not.toContain('source_unreachable');
    expect(failure.textContent).toContain('203.0.113.9');

    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    expect(JSON.parse(String((mocks.fetch.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ action: 'retry' });
  });

  it('keeps the feed table and the options used after the pull, with the files it stored', async () => {
    await renderPanel(jobDetails({
      state: 'uploaded',
      pullOptions: { since: '2026-06-01', excludeBoards: ['board-1'] },
      pullProgress: {
        phase: 'stored',
        feeds: [{ feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 400, selected: 120, received: 120, parts: 2, state: 'stored' }],
        finishedAt: '2026-12-11T10:00:00.000Z',
      },
      sourceFiles: [{ fileId: 'file-1', name: 'TicketsView.json.part0001', size: 2048 }],
    }));

    expect(screen.getByTestId('amp-pull-feeds').textContent).toContain('120');
    expect(screen.getByTestId('amp-pull-options-used').textContent).toMatch(/on or after/i);
    // The date the review step was set to, with no time of day to shift it.
    expect(screen.getByTestId('amp-pull-options-used').textContent).toContain('6/1/2026');
    expect(screen.getByTestId('amp-pull-options-used').textContent).not.toMatch(/\d:\d\d/);
    expect(screen.getByTestId('amp-pull-options-used').textContent).toMatch(/Boards left out/i);
    // A stored part is downloadable through the job's own route.
    const link = screen.getByText('Download') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/api/migrations/job-1/sources/file-1');
    // Nothing to start: the pull is over.
    expect(screen.queryByText('Start copying')).toBeNull();
  });

  it('leaves a conversion failure to the conversion, with no second copy of it', async () => {
    // The pull finished; what failed afterwards is the conversion, which has
    // its own panel and its own retry. Copying every record again is not the
    // answer to a package that would not convert.
    await renderPanel(jobDetails({
      state: 'failed',
      failureCode: 'package_invalid',
      pullProgress: {
        phase: 'stored',
        feeds: [{ feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 400, selected: 120, received: 120, parts: 1, state: 'stored' }],
        storedParts: [{ feed: 'TicketsView', fileName: 'TicketsView.json', part: 1, fileId: 'file-1', records: 120, bytes: 2048 }],
        finishedAt: '2026-12-11T10:00:00.000Z',
      },
    }));

    expect(screen.queryByTestId('amp-pull-failure')).toBeNull();
    expect(screen.queryByText('Try again')).toBeNull();
    // The record of what was copied stays, which is what this section is for.
    expect(screen.getByTestId('amp-pull-feeds').textContent).toContain('TicketsView');
  });

  it('offers Try again when a finished copy can no longer name all its parts', async () => {
    await renderPanel(jobDetails({
      state: 'failed',
      failureCode: 'package_invalid',
      pullProgress: {
        phase: 'stored',
        feeds: [{ feed: 'TicketsView', fileName: 'TicketsView.json', atSource: 400, selected: 120, received: 120, parts: 2, state: 'stored' }],
        // Part two is gone: the retention sweep reclaimed it, so there is
        // nothing left to convert and only the source has the records.
        storedParts: [{ feed: 'TicketsView', fileName: 'TicketsView.json', part: 1, fileId: 'file-1', records: 60, bytes: 2048 }],
        finishedAt: '2026-12-11T10:00:00.000Z',
      },
    }));

    expect(screen.getByTestId('amp-pull-incomplete').textContent).toMatch(/could no longer be found/i);
    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    expect(JSON.parse(String((mocks.fetch.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ action: 'retry' });
  });
});

describe('saved connections', () => {
  const connection = {
    connectionId: 'conn-1',
    sourceType: 'mspmanager-odata',
    name: 'Northwind',
    summary: { baseUrl: 'https://api.mspmanager.com/odata' },
    createdBy: 'user-1',
    createdByName: 'Alice Liddell',
    createdAt: '2026-12-01T09:00:00.000Z',
    lastUsedAt: '2026-12-05T09:00:00.000Z',
    lastPullStartedAt: '2026-12-05T09:00:00.000Z',
    sourceAccountKey: 'Northwind',
    inUse: false,
  };

  const renderCard = async (connections: unknown[] | Error) => {
    mocks.connections = connections;
    const { default: MigrationConnectionsCard } = await import('@/components/settings/migrations/MigrationConnectionsCard');
    const onJobCreated = vi.fn();
    await act(async () => { render(<MigrationConnectionsCard onJobCreated={onJobCreated} />); });
    await act(async () => { await Promise.resolve(); });
    return onJobCreated;
  };

  it('pulls again with the same account key and the previous pull as the since date', async () => {
    const onJobCreated = await renderCard([connection]);
    const listed = screen.getByTestId('amp-pull-connections').textContent ?? '';
    expect(listed).toContain('Northwind');
    // What is stored is keyed by the puller's field names; what the operator
    // reads is the label the form used for the same field.
    expect(listed).toContain('API address: https://api.mspmanager.com/odata');
    expect(listed).not.toContain('baseUrl');
    // Which source it is, and whose credential (F049).
    expect(listed).toContain('N-able MSP Manager');
    expect(listed).toContain('Alice Liddell');

    await act(async () => { fireEvent.click(screen.getByText('Pull again')); });

    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/migrations/jobs');
    expect(JSON.parse(String(init.body))).toEqual({
      sourceType: 'mspmanager-odata',
      connectionId: 'conn-1',
      sourceAccountKey: 'Northwind',
      pullOptions: { since: '2026-12-05' },
    });
    expect(onJobCreated).toHaveBeenCalledWith('job-new');
  });

  it('removes a connection, and refuses while an import is using it', async () => {
    await renderCard([{ ...connection, inUse: true }]);
    expect(screen.getByText('Remove')).toBeDisabled();
    expect(screen.getByTestId('amp-pull-connections').textContent).toMatch(/An import is using this connection/i);

    cleanup();
    await renderCard([connection]);
    await act(async () => { fireEvent.click(screen.getByText('Remove')); });
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/migrations/connections/conn-1');
    expect(init.method).toBe('DELETE');
  });

  /**
   * The listing needs `import_export:manage` and the settings tab is not gated
   * on it, so a role that legitimately has this page with `import_export:read`
   * only (Dispatcher) is refused it. That used to render the card around a
   * destructive "You do not have permission to import or export data." on
   * every single load. There is nothing to show them, so nothing shows —
   * including when a production build has replaced the refusal with a digest,
   * which is why the reason is not inspected.
   */
  it('shows nothing at all when the listing is refused', async () => {
    const { default: MigrationConnectionsCard } = await import('@/components/settings/migrations/MigrationConnectionsCard');
    const refusals = [
      new Error('Permission denied for imports & exports'),
      Object.assign(new Error('An error occurred in the Server Components render'), { digest: '3862109841' }),
    ];
    for (const refusal of refusals) {
      mocks.connections = refusal;
      let container: HTMLElement | undefined;
      await act(async () => { container = render(<MigrationConnectionsCard onJobCreated={vi.fn()} />).container; });
      await act(async () => { await Promise.resolve(); });
      expect(container?.textContent, refusal.message).toBe('');
      expect(screen.queryByTestId('amp-pull-connections'), refusal.message).toBeNull();
      cleanup();
    }
  });
});

/**
 * Which half of the job page a pulled job gets. The pull's record outlives the
 * pull, so the job's state alone cannot decide: a conversion that failed after
 * a successful pull was rendering the pull panel, which hid the diagnostics and
 * the failure details that explain it and offered a full re-download instead.
 */
describe('whose stage a pulled job is on', () => {
  const stage = (overrides: Record<string, unknown>) =>
    isMigrationPullStage({ sourceOrigin: 'pull', state: 'failed', ...overrides } as never);

  it('belongs to the pull while it connects, waits and copies', () => {
    for (const state of ['connecting', 'pull_review', 'pulling']) {
      expect(stage({ state, pullProgress: null }), state).toBe(true);
    }
  });

  it('belongs to the pull when it failed or was cancelled before finishing', () => {
    expect(stage({ state: 'failed', pullProgress: { phase: 'failed' } })).toBe(true);
    expect(stage({ state: 'cancelled', pullProgress: { phase: 'failed' } })).toBe(true);
  });

  it('hands a finished pull back to conversion, whatever happened next', () => {
    expect(stage({ state: 'failed', pullProgress: { phase: 'stored' } })).toBe(false);
    expect(stage({ state: 'cancelled', pullProgress: { phase: 'stored' } })).toBe(false);
    expect(stage({ state: 'needs_configuration', pullProgress: { phase: 'stored' } })).toBe(false);
    expect(stage({ state: 'completed', pullProgress: { phase: 'stored' } })).toBe(false);
  });

  it('never claims an uploaded job', () => {
    expect(isMigrationPullStage({ sourceOrigin: 'upload', state: 'failed', pullProgress: null } as never)).toBe(false);
  });
});

/**
 * The summary has to repeat the date the operator picked. The review step's
 * input is a date with no time, so `since` is stored as `YYYY-MM-DD`; reading
 * that back with a timestamp formatter parses it as UTC midnight and names the
 * day before in every zone behind UTC — a pull set to January 1 2025 reported
 * itself as "12/31/2024, 7:00:00 PM" in New York.
 */
describe('the since date a pull summary repeats', () => {
  const withTimeZone = (zone: string, assert: () => void) => {
    // Node re-reads the zone when TZ changes, so this moves the browser.
    vi.stubEnv('TZ', zone);
    try {
      assert();
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it('names the calendar date that was picked, in a zone behind UTC', () => {
    withTimeZone('America/New_York', () => {
      expect(formatMigrationSince('2025-01-01', 'en')).toBe('1/1/2025');
    });
  });

  it('names the same date ahead of UTC, and never a time', () => {
    withTimeZone('Asia/Tokyo', () => {
      expect(formatMigrationSince('2025-01-01', 'en')).toBe('1/1/2025');
    });
  });

  it('still shows a timestamp option as a timestamp', () => {
    withTimeZone('UTC', () => {
      // The CLI accepts a full instant; that one does carry a time of day.
      expect(formatMigrationSince('2026-06-01T10:30:00.000Z', 'en')).toBe(
        formatMigrationTimestamp('2026-06-01T10:30:00.000Z', 'en'),
      );
    });
  });

  it('says nothing for no date, or one it cannot read', () => {
    expect(formatMigrationSince(null, 'en')).toBe('—');
    expect(formatMigrationSince('', 'en')).toBe('—');
    expect(formatMigrationSince('2025-13-45', 'en')).toBe('—');
  });
});

describe('the pull copy', () => {
  it('is translated in every locale, with the same keys as English', () => {
    const leaves = (node: Record<string, unknown>, prefix = ''): string[] => Object.entries(node)
      .flatMap(([key, value]) => (value && typeof value === 'object'
        ? leaves(value as Record<string, unknown>, `${prefix}${key}.`)
        : [`${prefix}${key}`]));
    const english = leaves((en as any).importExport.migration.pull).sort();
    expect(english.length).toBeGreaterThan(50);

    for (const [locale, pack] of Object.entries({ de, es, fr, it: itLocale, nl, pl, pt, sv })) {
      const pull = (pack as any).importExport.migration.pull;
      expect(leaves(pull).sort(), locale).toEqual(english);
      for (const key of english) {
        const value = key.split('.').reduce<any>((current, part) => current?.[part], pull);
        expect(typeof value, `${locale} ${key}`).toBe('string');
        expect(String(value).trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
      // The notice must not promise a hash in any language either.
      expect(String(pull.connect.credentialNotice).toLowerCase(), locale).not.toContain('hash');
    }
  });
});

describe('spreadsheet upload errors', () => {
  async function chooseSpreadsheet() {
    await openDialog();
    await act(async () => {
      fireEvent.change(document.getElementById('amp-package-file-input')!, {
        target: { files: [new File(['name,email\nAda,a@example.com'], 'contacts.csv')] },
      });
    });
  }

  async function readColumns() {
    await act(async () => { fireEvent.click(document.getElementById('amp-upload-next-button')!); });
  }

  it.each([
    ['en', 'Row 14 has 6 columns but the header row has 5. Check for a missing or extra separator.'],
    ['de', 'Zeile 14 hat 6 Spalten, die Kopfzeile hat jedoch 5. Prüfen Sie, ob ein Trennzeichen fehlt oder zu viel ist.'],
  ])('interpolates the row and widths in %s', async (locale, message) => {
    // Open using the translated dialog launcher before changing the locale.
    await chooseSpreadsheet();
    mocks.locale = locale;
    mocks.fetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'AMP_SPREADSHEET_ROW_WIDTH', params: { row: 14, actual: 6, expected: 5 } }),
    });
    await readColumns();
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('lists skip reasons from the bounded spreadsheet upload', async () => {
    await chooseSpreadsheet();
    await act(async () => {
      fireEvent.change(document.getElementById('amp-spreadsheet-entity')!, { target: { value: 'contacts' } });
    });
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ headers: ['name', 'email'], mapping: { name: 'full_name', email: 'email' }, sampleRows: [] }),
    }).mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        error: 'AMP_PACKAGE_NO_IMPORTABLE_RECORDS',
        diagnostics: [{ code: 'CSV_MISSING_REQUIRED', severity: 'warning', message: 'Email is required.', params: { columns: 'email' } }],
      }),
    });
    await readColumns();
    const submit = document.getElementById('amp-upload-submit-button')!;
    expect(submit).toBeEnabled();
    await act(async () => { fireEvent.click(submit); });
    expect(mocks.fetch).toHaveBeenLastCalledWith('/api/migrations/spreadsheet', expect.objectContaining({ method: 'POST' }));
    expect(screen.getByText('This package contained no importable records.')).toBeInTheDocument();
    expect(screen.getByText('Required fields are missing: email. The row was skipped.')).toBeInTheDocument();
  });
});
