/** @vitest-environment jsdom */
import React from 'react';
import { useFormFieldControl } from '@alga-psa/ui/components/FormFieldContext';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import englishCommon from '../../../../public/locales/en/common.json';
import englishSettings from '../../../../public/locales/en/msp/settings.json';
import type { TenantExportEstimate, TenantExportJobRecord } from '@/lib/migrations/types';

const actions = vi.hoisted(() => ({
  listTenantExports: vi.fn(),
  getTenantExportDetails: vi.fn(),
  cancelTenantExport: vi.fn(),
  estimateTenantExport: vi.fn(),
  startTenantExport: vi.fn(),
}));

const english = createInstance();
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: english.getFixedT('en', namespace),
    i18n: { language: 'en' },
  }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/migrations/tenantExportActions', () => actions);
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: function MockSelect({ options, value, onValueChange, id }: any) {
    const field = useFormFieldControl(id);
    return (
      <select id={id} {...field.aria} value={value} onChange={event => onValueChange(event.target.value)}>
        {options.map((option: any) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    );
  },
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange }: any) => (
    <input id={id} type="checkbox" checked={checked} onChange={event => onCheckedChange(event.target.checked)} />
  ),
}));

const ExportsHome = (await import('@/components/settings/migrations/ExportsHome')).default;
const ExportDetail = (await import('@/components/settings/migrations/ExportDetail')).default;
const NewExportDialog = (await import('@/components/settings/migrations/NewExportDialog')).default;

const exportRecord = (overrides: Partial<TenantExportJobRecord> = {}): TenantExportJobRecord => ({
  exportJobId: 'export-1',
  requestedBy: 'user-1',
  state: 'completed',
  formats: ['amp', 'csv'],
  includeFiles: true,
  profile: 'tenant_owner',
  jobId: 'job-1',
  packageId: 'package-1',
  progress: null,
  rowCounts: { tickets: 42 },
  exclusions: [],
  artifacts: [
    { kind: 'amp', fileId: 'file-amp', fileName: 'export.amp', size: 2048, sha256: 'a'.repeat(64) },
    { kind: 'csv', fileId: 'file-csv', fileName: 'export-csv.zip', size: 1024, sha256: 'b'.repeat(64) },
  ],
  error: null,
  errorCode: null,
  errorValues: null,
  queuedAt: '2026-12-07T10:00:00.000Z',
  startedAt: '2026-12-07T10:00:01.000Z',
  cancelRequestedAt: null,
  completedAt: '2026-12-07T10:05:00.000Z',
  expiresAt: '2099-12-14T10:05:00.000Z',
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:05:00.000Z',
  ...overrides,
});

const list = (exports: TenantExportJobRecord[], overrides: Partial<{ canManage: boolean }> = {}) => ({
  exports,
  active: exports.find(record => ['queued', 'running'].includes(record.state)) ?? null,
  userNames: { 'user-1': 'Ada Lovelace' },
  canManage: overrides.canManage ?? true,
});

const estimate = (overrides: Partial<TenantExportEstimate> = {}): TenantExportEstimate => ({
  entities: [{ entity: 'tickets', count: 4200 }, { entity: 'contacts', count: 120 }, { entity: 'invoices', count: 310 }],
  totalRows: 4630,
  fileCount: 18,
  fileBytes: 5_000_000,
  invoicePdfsToRender: 0,
  exceeded: [],
  notices: [],
  fitsWithFiles: true,
  fitsRecordsOnly: true,
  ...overrides,
});

beforeEach(async () => {
  vi.resetAllMocks();
  await english.init({
    lng: 'en',
    defaultNS: 'msp/settings',
    resources: { en: { common: englishCommon, 'msp/settings': englishSettings } },
  });
  actions.estimateTenantExport.mockResolvedValue(estimate());
  actions.startTenantExport.mockResolvedValue({ exportJobId: 'export-2' });
  actions.cancelTenantExport.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('the exports history (T050, T053, T055, T057, T059)', () => {
  it('shows expiry and another run before retention updates the completed row', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord({ expiresAt: '2000-01-01T00:00:00Z' })]));
    render(<ExportsHome onSelectExport={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Run again' })).toBeTruthy();
    expect(screen.getByText('Expired')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });

  it('explains both formats when there is nothing to show yet', async () => {
    actions.listTenantExports.mockResolvedValue(list([]));
    render(<ExportsHome onSelectExport={vi.fn()} />);

    expect(await screen.findByText('No exports yet')).toBeTruthy();
    expect(screen.getByText(/AMP is a validated archive/)).toBeTruthy();
    expect(screen.getByText(/can import an AMP 2\.7 package with files into a new workspace/)).toBeTruthy();
    expect(screen.getByText(/A CSV bundle is a ZIP/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Read the AMP package reference' })).toBeTruthy();
  });

  it('offers both downloads and the expiry of a completed export', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord()]));
    render(<ExportsHome onSelectExport={vi.fn()} />);

    expect(await screen.findByRole('button', { name: 'Download AMP package' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download CSV bundle' })).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('3 kB')).toBeTruthy();
  });

  it('offers no download for an expired export, only another run', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord({ state: 'expired' })]));
    render(<ExportsHome onSelectExport={vi.fn()} />);

    expect(await screen.findByRole('button', { name: 'Run again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });

  it('refuses a second export while one is running, and allows one once it ends', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord({ state: 'running', artifacts: [], expiresAt: null })]));
    const active = render(<ExportsHome onSelectExport={vi.fn()} />);

    const start = await screen.findByRole('button', { name: 'New export' });
    expect(start.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/One export runs at a time/)).toBeTruthy();

    // Cancelling the running one is the way out, and the row offers it.
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(actions.cancelTenantExport).toHaveBeenCalledWith('export-1');

    active.unmount();
    actions.listTenantExports.mockResolvedValue(list([exportRecord()]));
    render(<ExportsHome onSelectExport={vi.fn()} />);
    const enabled = await screen.findByRole('button', { name: 'New export' });
    expect(enabled.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(/One export runs at a time/)).toBeNull();
  });

  // import_export:read sees the history and nothing that would change it.
  it('shows a read-only user the history with no controls', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord()], { canManage: false }));
    render(<ExportsHome onSelectExport={vi.fn()} />);

    expect(await screen.findByText('Ada Lovelace')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New export' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  // The reason is a code plus values on the row, so it reads as a sentence in
  // the admin's language rather than the worker's English.
  it('states why an export failed instead of showing the server sentence', async () => {
    actions.listTenantExports.mockResolvedValue(list([
      exportRecord({
        state: 'failed',
        artifacts: [],
        expiresAt: null,
        error: 'The AMP rowsPerEntity limit of 500000 was exceeded while exporting tickets.',
        errorCode: 'LIMIT',
        errorValues: { limit: 'rowsPerEntity', value: 500_000, entity: 'tickets' },
      }),
    ]));
    render(<ExportsHome onSelectExport={vi.fn()} />);

    expect(await screen.findByText(/Tickets has more records than the 500,000/)).toBeTruthy();
    expect(screen.queryByText(/rowsPerEntity/)).toBeNull();
  });

  // "Run again" in a detail view hands the list this flag; one dialog serves both.
  it('opens the dialog when another surface asked for a new export', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord({ state: 'failed', artifacts: [] })]));
    const handled = vi.fn();
    render(<ExportsHome onSelectExport={vi.fn()} startNewExport onNewExportHandled={handled} />);

    expect(await screen.findByText('New export', { selector: 'h2, h3, div' })).toBeTruthy();
    await waitFor(() => expect(actions.estimateTenantExport).toHaveBeenCalled());
    expect(handled).toHaveBeenCalled();
  });

  it('does not open it while an export is already running', async () => {
    actions.listTenantExports.mockResolvedValue(list([exportRecord({ state: 'running', artifacts: [] })]));
    render(<ExportsHome onSelectExport={vi.fn()} startNewExport onNewExportHandled={vi.fn()} />);

    await screen.findByText('Running');
    expect(actions.estimateTenantExport).not.toHaveBeenCalled();
  });
});

describe('localized streaming download failures on both export screens (T098)', () => {
  it.each(['history', 'detail'])('keeps %s open and displays a localized failure from its own frame', async view => {
    const record = exportRecord();
    actions.listTenantExports.mockResolvedValue(list([record]));
    actions.getTenantExportDetails.mockResolvedValue({ export: record, downloads: [], userNames: {}, canManage: true });
    const mounted = render(view === 'history'
      ? <ExportsHome onSelectExport={vi.fn()} />
      : <ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    const originalUrl = window.location.href;
    await userEvent.click(await screen.findByRole('button', { name: 'Download AMP package' }));
    const frame = document.querySelector('iframe')!;
    expect(frame).toBeTruthy();
    expect(frame.hidden).toBe(true);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    const requestId = new URL(frame.src).searchParams.get('downloadRequest');
    const data = { type: 'tenant-export-download-error', requestId, error: 'IMPORT_EXPORT_PERMISSION_DENIED' };
    // Neither a forged source nor a stale request can inject an error into Settings.
    act(() => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: window, data })));
    act(() => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow, data: { ...data, requestId: 'wrong' } })));
    act(() => window.dispatchEvent(new MessageEvent('message', { origin: 'https://unrelated.example', source: frame.contentWindow, data })));
    expect(screen.queryByText(/You no longer have permission/)).toBeNull();
    act(() => window.dispatchEvent(new MessageEvent('message', { origin: 'null', source: frame.contentWindow, data })));
    expect(await screen.findByText(/You no longer have permission to download this export/)).toBeTruthy();
    expect(screen.queryByText('IMPORT_EXPORT_PERMISSION_DENIED')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(window.location.href).toBe(originalUrl);
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV bundle' }));
    expect(document.querySelector('iframe')).toBeTruthy();
    mounted.unmount();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('goes back to the exports list through the shared back control', async () => {
    actions.getTenantExportDetails.mockResolvedValue({
      export: exportRecord(), downloads: [], userNames: {}, canManage: true,
    });
    const onBack = vi.fn();
    render(<ExportDetail exportJobId="export-1" onBack={onBack} onRunAgain={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Back to exports' }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('keeps an expired detail inventory without claiming retention already deleted it', async () => {
    actions.getTenantExportDetails.mockResolvedValue({
      export: exportRecord({ expiresAt: '2000-01-01T00:00:00Z' }), downloads: [], userNames: {}, canManage: true,
    });
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Run again' })).toBeTruthy();
    expect(screen.getByText('Expired')).toBeTruthy();
    expect(screen.getByText('Artifacts')).toBeTruthy();
    expect(screen.getByText(/This export has expired/)).toBeTruthy();
    expect(screen.queryByText(/have been deleted/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });
});

describe('the new export dialog (T051, T052)', () => {
  it('shows the estimate and starts what was chosen', async () => {
    const onStarted = vi.fn();
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={onStarted} />);

    expect(await screen.findByText(/4,630 records · 18 files/)).toBeTruthy();
    expect(screen.getByText(/to import the data into a new workspace/)).toBeTruthy();
    expect(screen.getByText('Tickets')).toBeTruthy();
    // Billing travels with a tenant's own export, so the estimate names it (T078).
    expect(screen.getByText('Invoices')).toBeTruthy();
    expect(screen.getByText('310')).toBeTruthy();

    await userEvent.selectOptions(screen.getByLabelText('Format'), 'csv');
    await userEvent.click(screen.getByLabelText('Include files'));
    await userEvent.click(screen.getByRole('button', { name: 'Start export' }));

    await waitFor(() =>
      expect(actions.startTenantExport).toHaveBeenCalledWith({ formats: ['csv'], includeFiles: false })
    );
    expect(onStarted).toHaveBeenCalledWith('export-2');
  });

  it('says how many invoice PDFs an export with files has to make', async () => {
    actions.estimateTenantExport.mockResolvedValue(estimate({ invoicePdfsToRender: 1240 }));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);
    expect(await screen.findByText(/without a PDF that can be confirmed as the issued one: 1,240\./)).toBeTruthy();
    await userEvent.click(document.getElementById('tenant-export-include-files-switch')!);
    expect(screen.queryByText(/without a PDF that can be confirmed/)).toBeNull();
  });

  it('offers records only when the files cannot fit, and turns them off', async () => {
    actions.estimateTenantExport.mockResolvedValue(estimate({
      fileBytes: 2_000_000_000,
      exceeded: [{ limit: 'packageBytes', value: 1_073_741_824, actual: 2_000_000_000 }],
      fitsWithFiles: false,
      fitsRecordsOnly: true,
    }));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);

    expect(await screen.findByText(/more than the 1,073,741,824 bytes one package may hold/)).toBeTruthy();
    expect(screen.getByText(/Export records only and the export will fit/)).toBeTruthy();
    expect((screen.getByLabelText('Include files') as HTMLInputElement).checked).toBe(false);
  });

  // An oversize attachment is excluded by the exporter and declared; asking for
  // everything must not quietly become a records-only export.
  it('keeps the files when one attachment is over the per-file limit', async () => {
    actions.estimateTenantExport.mockResolvedValue(estimate({
      notices: [{ limit: 'attachmentBytes', value: 104_857_600, actual: 1 }],
    }));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);

    expect(await screen.findByText(/1 file\(s\) are larger than the 104,857,600-byte per-file limit/)).toBeTruthy();
    expect(screen.queryByText(/Export records only and the export will fit/)).toBeNull();
    expect((screen.getByLabelText('Include files') as HTMLInputElement).checked).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Start export' }));
    await waitFor(() =>
      expect(actions.startTenantExport).toHaveBeenCalledWith({ formats: ['amp', 'csv'], includeFiles: true })
    );
  });
});

describe('one export in detail (T055, T056, T058)', () => {
  const details = (record: TenantExportJobRecord, overrides: Record<string, unknown> = {}) => ({
    export: record,
    downloads: [{ downloadId: 'download-1', artifactKind: 'amp', userId: 'user-1', downloadedAt: '2026-12-07T11:00:00.000Z' }],
    userNames: { 'user-1': 'Ada Lovelace' },
    canManage: true,
    ...overrides,
  });

  it('lists counts, artifacts with their digests and who downloaded them', async () => {
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({
      rowCounts: { tickets: 42, invoices: 310, contract_lines: 8 },
      exclusions: [{ reason: 'secret', detail: 'Credential vault material…', code: 'CREDENTIALS' }],
    })));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);

    expect(await screen.findByText('Records exported')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('Invoices')).toBeTruthy();
    expect(screen.getByText('310')).toBeTruthy();
    expect(screen.getByText('Contract lines')).toBeTruthy();
    expect(screen.getByText('a'.repeat(64))).toBeTruthy();
    expect(screen.getByText(/Credential vault material and connection secrets are never exported/)).toBeTruthy();
    expect(screen.getByText('Download history')).toBeTruthy();
    expect(screen.getAllByText('Ada Lovelace').length).toBeGreaterThan(0);
  });

  /**
   * The counts come from the snapshot's tables, auxiliary ones included: a
   * tenant with a declared asset attribute produced `custom_field_values`,
   * which read as raw English snake_case beside translated entity names.
   */
  it('labels the auxiliary tables of the snapshot and shows neither exclusions nor the byte index', async () => {
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({
      rowCounts: { tickets: 42, custom_field_values: 412, package_diagnostics: 3, attachments: 18, exclusions: 2 },
    })));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);

    expect(await screen.findByText('Records exported')).toBeTruthy();
    expect(screen.getByText('Custom field values')).toBeTruthy();
    expect(screen.getByText('412')).toBeTruthy();
    expect(screen.getByText('Package notes')).toBeTruthy();
    expect(screen.queryByText('custom_field_values')).toBeNull();
    expect(screen.queryByText('package_diagnostics')).toBeNull();
    expect(screen.queryByText('Attachments')).toBeNull();
    expect(screen.queryByText('18')).toBeNull();
  });

  /**
   * A failed export may still name the bytes its worker could not delete, so
   * retention can find them. Those are not an inventory: nothing offers them,
   * and the next sweep deletes them.
   */
  it('shows no artifact inventory for a failed export whose bytes are awaiting the sweep', async () => {
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({
      state: 'failed',
      error: 'connect ETIMEDOUT',
      errorCode: 'UNKNOWN',
    })));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);

    expect(await screen.findByText(/The export failed before it could be written/)).toBeTruthy();
    expect(screen.queryByText(/connect ETIMEDOUT/)).toBeNull();
    expect(screen.queryByText('Artifacts')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });

  // The label promised another export; it has to ask for one.
  it('asks for another export from a failed one, and not from a completed one', async () => {
    const onRunAgain = vi.fn();
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({
      state: 'failed',
      artifacts: [],
      error: 'The worker running this export reported a failure. Nothing was stored; run the export again.',
      errorCode: 'RUNNER_LOST',
    })));
    const failed = render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={onRunAgain} />);

    expect(await screen.findByText(/The worker running this export reported a failure/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(onRunAgain).toHaveBeenCalled();

    failed.unmount();
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord()));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={onRunAgain} />);
    expect(await screen.findByRole('button', { name: 'Download AMP package' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
  });

  it('says where the invoice PDFs came from, and names every invoice without one', async () => {
    const numbers = Array.from({ length: 73 }, (_unused, index) => `INV-${index + 1}`);
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({
      rowCounts: { invoices: 90, 'invoices.pdf_stored': 11, 'invoices.pdf_rendered': 6, 'invoices.pdf_missing': 73 },
      exclusions: [
        { reason: 'deferred', detail: 'prose', code: 'INVOICE_PDFS_RENDERED', entity: 'invoices', count: 6, fields: '2026-12-07T10:03:00.000Z' },
        { reason: 'attachment_unreadable', detail: 'prose', code: 'INVOICE_PDF_MISSING', entity: 'invoices', occurrences: 73, names: numbers },
      ],
    })));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);

    expect(await screen.findByText('PDFs of finalized invoices and credit notes')).toBeTruthy();
    expect(screen.getByText('The PDF stored with the invoice, unchanged').nextSibling?.textContent).toBe('11');
    expect(screen.getByText(/^Made for this export on 12.*, because no stored PDF could be confirmed as the issued one/).nextSibling?.textContent).toBe('6');
    expect(screen.getByText(/^No PDF: no stored PDF could be confirmed/).nextSibling?.textContent).toBe('73');
    const listed = () => document.getElementById('tenant-export-invoices-without-pdf')!.textContent!.split(', ');
    expect(listed()).toEqual(numbers.slice(0, 50));
    await userEvent.click(screen.getByRole('button', { name: 'Show all 73' }));
    expect(listed()).toEqual(numbers);
    await userEvent.click(screen.getByRole('button', { name: 'Show the first 50 only' }));
    expect(listed()).toHaveLength(50);
    // Said once, and not counted as a record type.
    expect(screen.queryByText('Left out of this export')).toBeNull();
    expect(screen.getAllByText('90')).toHaveLength(1);
    expect(screen.queryByText(/pdf_/)).toBeNull();
  });

  it('says how far the invoice PDFs are while they are made', async () => {
    const running = (done: number) => details(exportRecord({ state: 'running', artifacts: [], expiresAt: null, progress: { entity: 'invoices', entitiesDone: 1, entitiesTotal: 1, rows: 90, files: 11, pdfs: { done, total: 1240 } } }));
    actions.getTenantExportDetails.mockResolvedValue(running(120));
    const view = render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    expect(await screen.findByText('Making invoice PDFs: 120 of 1,240')).toBeTruthy();
    view.unmount();
    actions.getTenantExportDetails.mockResolvedValue(running(1240));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    expect(await screen.findByText(/90 records · 11 files/)).toBeTruthy();
  });

  it('cancels a running export from its detail view', async () => {
    actions.getTenantExportDetails.mockResolvedValue(details(exportRecord({ state: 'running', artifacts: [] })));
    render(<ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(actions.cancelTenantExport).toHaveBeenCalledWith('export-1');
  });
});

describe('estimate admission and unknown action failures (T099, T100)', () => {
  it('disables Start for an entity overflow for both formats, even without files', async () => {
    actions.estimateTenantExport.mockResolvedValue(estimate({
      exceeded: [{ limit: 'rowsPerEntity', entity: 'tickets', value: 500_000, actual: 500_001 }],
      fitsRecordsOnly: false, fitsWithFiles: false,
    }));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);
    await screen.findByText(/Tickets has 500,001 records/);
    const start = screen.getByRole('button', { name: 'Start export' });
    expect(start.hasAttribute('disabled')).toBe(true);
    await userEvent.click(screen.getByLabelText('Include files'));
    await userEvent.selectOptions(screen.getByLabelText('Format'), 'csv');
    expect(start.hasAttribute('disabled')).toBe(true);
    await userEvent.click(start);
    expect(actions.startTenantExport).not.toHaveBeenCalled();
  });

  it('requires records only for a file overage and blocks Start if files are turned back on', async () => {
    actions.estimateTenantExport.mockResolvedValue(estimate({
      exceeded: [{ limit: 'packageBytes', value: 100, actual: 101 }],
      fitsRecordsOnly: true, fitsWithFiles: false,
    }));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);
    await screen.findByText(/Export records only and the export will fit/);
    const start = screen.getByRole('button', { name: 'Start export' });
    expect(start.hasAttribute('disabled')).toBe(false);
    await userEvent.click(screen.getByLabelText('Include files'));
    expect(start.hasAttribute('disabled')).toBe(true);
  });

  it('keeps Start disabled and localizes an unknown estimate failure', async () => {
    actions.estimateTenantExport.mockRejectedValue(new Error('Failed to fetch'));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);
    expect(await screen.findByText('The export estimate could not be loaded.')).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start export' }).hasAttribute('disabled')).toBe(true);
  });

  it('ignores a previous estimate that resolves after reopening the dialog', async () => {
    let finishOld!: (value: TenantExportEstimate) => void;
    actions.estimateTenantExport.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }));
    const props = { onClose: vi.fn(), onStarted: vi.fn() };
    const mounted = render(<NewExportDialog isOpen {...props} />);
    mounted.rerender(<NewExportDialog isOpen={false} {...props} />);
    actions.estimateTenantExport.mockRejectedValueOnce(new Error('Failed to fetch'));
    mounted.rerender(<NewExportDialog isOpen {...props} />);
    await screen.findByText('The export estimate could not be loaded.');
    await act(async () => { finishOld(estimate()); });
    expect(screen.queryByText(/4,630 records/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Start export' }).hasAttribute('disabled')).toBe(true);
  });

  it('says that a full import is in the way instead of opening an export that cannot run', async () => {
    actions.startTenantExport.mockResolvedValue({ error: 'TENANT_IMPORT_ACTIVE' });
    const onStarted = vi.fn();
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={onStarted} />);
    await screen.findByText(/4,630 records/);
    await userEvent.click(screen.getByRole('button', { name: 'Start export' }));
    expect(await screen.findByText(/A full import into this workspace is not finished, so no export can run/)).toBeTruthy();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('localizes an unknown Start failure', async () => {
    actions.startTenantExport.mockRejectedValue(new Error('Failed to fetch'));
    render(<NewExportDialog isOpen onClose={vi.fn()} onStarted={vi.fn()} />);
    await screen.findByText(/4,630 records/);
    await userEvent.click(screen.getByRole('button', { name: 'Start export' }));
    expect(await screen.findByText('The export could not be started.')).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });

  it.each(['history', 'detail'])('localizes unknown load errors on %s', async view => {
    actions.listTenantExports.mockRejectedValue(new Error('Failed to fetch'));
    actions.getTenantExportDetails.mockRejectedValue(new Error('Failed to fetch'));
    render(view === 'history' ? <ExportsHome onSelectExport={vi.fn()} />
      : <ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    expect(await screen.findByText('Failed to load exports.')).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });

  it.each(['history', 'detail'])('localizes unknown cancel errors on %s', async view => {
    const record = exportRecord({ state: 'running', artifacts: [] });
    actions.listTenantExports.mockResolvedValue(list([record]));
    actions.getTenantExportDetails.mockResolvedValue({ export: record, downloads: [], userNames: {}, canManage: true });
    actions.cancelTenantExport.mockRejectedValue(new Error('Failed to fetch'));
    render(view === 'history' ? <ExportsHome onSelectExport={vi.fn()} />
      : <ExportDetail exportJobId="export-1" onBack={vi.fn()} onRunAgain={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The export could not be cancelled.')).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });
});
