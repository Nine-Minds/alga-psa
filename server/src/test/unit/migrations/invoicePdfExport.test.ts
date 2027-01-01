import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import type { InvoicePdfExportRequest } from '@alga-psa/shared/lib/invoicePdfExport';

const world = vi.hoisted(() => ({ reopened: new Set<string>(), generatePDF: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  runWithTenant: (_tenant: string, work: () => unknown) => work(),
  // The one query rendering makes: which invoices of the batch are still finalized.
  tenantDb: () => ({ table: () => {
    let ids: string[] = [];
    const query = { where: () => query, whereIn: (_column: string, values: string[]) => { ids = values; return query; }, pluck: async () => ids.filter(id => !world.reopened.has(id)) };
    return query;
  } }),
}));
vi.mock('@alga-psa/billing/services/pdfGenerationService', () => ({ createPDFGenerationService: () => ({ generatePDF: world.generatePDF }) }));

import { registerInvoicePdfExportRenderer } from '@alga-psa/shared/lib/invoicePdfExport';
import { directInvoicePdfExportRenderer, exportPdfConcurrency } from '@alga-psa/billing/services/invoicePdfExportRenderer';
import { exportPdfMinutes, renderInvoicePdfs, storedInvoicePdf, type FinalizedInvoice, type StoredInvoicePdf } from '@alga-psa/jobs/lib/migrations/invoicePdfs';
import { WorkspaceExportCancelledError, type WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'invoice-pdf-export-'));
  world.reopened.clear();
  world.generatePDF.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe('which stored PDF counts as the invoice’s own', () => {
  const copy = (overrides: Partial<StoredInvoicePdf> & { createdAt: Date }): StoredInvoicePdf =>
    ({ documentId: 'd', documentName: 'Invoice_INV-1.pdf', fileId: 'f', clientVisible: false, emailed: false, generated: true, filedAt: overrides.createdAt, ...overrides });
  const invoice = (copies: StoredInvoicePdf[], overrides: Partial<FinalizedInvoice> = {}): FinalizedInvoice =>
    ({ invoiceId: 'i', invoiceNumber: 'INV-1', finalizedAt: new Date('2026-10-05T00:00:00Z'), auditedAt: new Date('2026-10-05T15:00:00Z'), copies, ...overrides });
  const at = (time: string) => new Date(time);

  it('takes a copy the client can see, whenever it was made', () => {
    const published = copy({ fileId: 'published', clientVisible: true, createdAt: at('2026-10-05T09:00:00Z') });
    const later = copy({ fileId: 'later', createdAt: at('2026-10-09T09:00:00Z') });
    expect(storedInvoicePdf(invoice([later, published]))?.fileId).toBe('published');
    expect(storedInvoicePdf(invoice([copy({ fileId: 'older', clientVisible: true, createdAt: at('2026-10-01T09:00:00Z') }), published]))?.fileId).toBe('published');
  });

  it('takes the copy that was emailed, whenever it was made, before a later one', () => {
    const emailed = copy({ fileId: 'emailed', documentId: undefined, documentName: undefined, emailed: true, createdAt: at('2026-10-05T09:00:00Z') });
    const later = copy({ fileId: 'later', createdAt: at('2026-10-09T09:00:00Z') });
    expect(storedInvoicePdf(invoice([later, emailed]))?.fileId).toBe('emailed');
    expect(storedInvoicePdf(invoice([emailed, { ...later, clientVisible: true }]))?.fileId).toBe('later');
  });

  it('takes no copy from before the finalizing, also when both are of one day', () => {
    const morning = copy({ createdAt: at('2026-10-05T09:00:00Z') }), evening = copy({ fileId: 'evening', createdAt: at('2026-10-05T15:00:01Z') });
    expect(storedInvoicePdf(invoice([morning]))).toBeUndefined();
    expect(storedInvoicePdf(invoice([copy({ createdAt: at('2026-10-05T15:00:00Z') })]))).toBeUndefined();
    expect(storedInvoicePdf(invoice([morning, evening]))?.fileId).toBe('evening');
  });

  it('without an audit entry waits until the day of finalizing is over in every time zone', () => {
    const unaudited = (createdAt: string, overrides = {}) => storedInvoicePdf(invoice([copy({ createdAt: at(createdAt) })], { auditedAt: null, ...overrides }));
    expect(unaudited('2026-10-05T23:00:00Z')).toBeUndefined();
    expect(unaudited('2026-10-06T10:00:00Z')).toBeUndefined();
    expect(unaudited('2026-10-06T12:00:01Z')).toBeDefined();
    expect(unaudited('2026-12-01T12:00:00Z', { finalizedAt: null })).toBeUndefined();
  });

  it('ignores a PDF somebody else attached to the invoice', () => {
    const attached = copy({ documentName: 'Purchase order.pdf', generated: false, clientVisible: true, createdAt: at('2026-10-09T09:00:00Z') });
    expect(storedInvoicePdf(invoice([attached]))).toBeUndefined();
    expect(storedInvoicePdf(invoice([{ ...attached, documentName: 'Invoice_INV-1_rendered-for-export_2026-10-09.pdf' }]))).toBeUndefined();
    // A credit note takes its number when it is finalized; the copy made before the renumbering keeps the old name.
    expect(storedInvoicePdf(invoice([{ ...attached, generated: true, documentName: 'Invoice_DRAFT-9.pdf' }]))).toBeDefined();
  });
});

describe('rendering what is missing', () => {
  const context = { userId: 'user', exportJobId: 'export', attempt: 1, maxArtifactBytes: 1024 * 1024 * 1024 };
  const BYTES = 1000;

  async function render(count: number, options: {
    fails?: (index: number) => boolean; ceiling?: number; signals?: Parameters<typeof renderInvoicePdfs>[0]['signals']; onBatch?: (request: InvoicePdfExportRequest) => void; renderer?: false;
  } = {}) {
    const notes: WorkspaceExclusionNote[] = [], batches: string[][] = [], progress: Array<{ done: number; total: number }> = [];
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.shared.invoicePdfExport')];
    if (options.renderer !== false) registerInvoicePdfExportRenderer({ async render(request) {
      options.onBatch?.(request);
      batches.push([...request.invoiceIds]);
      return Promise.all(request.invoiceIds.map(async invoiceId => {
        if (options.fails?.(Number(invoiceId))) return { invoiceId, error: 'no' };
        const path = join(request.directory, `${invoiceId}.pdf`);
        await writeFile(path, Buffer.alloc(BYTES, invoiceId));
        return { invoiceId, path, size: BYTES, sha256: '' };
      }));
    } });
    let staged = 0;
    const rows = { invoices: [], attachments: [] } as unknown as AmpPackageRows;
    const pdfs = await renderInvoicePdfs({ db: {} as never, tenant: 'tenant', rows, plan: { pdfs: new Map(), toRender: Array.from({ length: count }, (_unused, index) => ({ invoiceId: String(index), invoiceNumber: `INV/${index}` })) },
      files: { directory, stageLocalFile: async path => {
        const { size } = await stat(path);
        if (options.ceiling != null && staged + size > options.ceiling) return null;
        staged += size;
        return { sha256: 'x', size };
      } },
      context,
      signals: { onExclusion: note => { notes.push(note); }, onProgress: update => { if (update.pdfs) progress.push(update.pdfs); }, ...options.signals } });
    const origins = [...pdfs.values()].map(pdf => pdf.origin);
    return { rows, notes, batches, progress, rendered: origins.filter(origin => origin === 'rendered_for_export').length, missing: origins.filter(origin => origin === 'none').length };
  }

  it('works in batches of ten, reports progress and marks every file', async () => {
    const { rows, batches, progress, rendered, notes } = await render(23, { fails: index => index === 4 });
    expect(batches.map(batch => batch.length)).toEqual([10, 10, 3]);
    expect(progress).toEqual([{ done: 0, total: 23 }, { done: 10, total: 23 }, { done: 20, total: 23 }, { done: 23, total: 23 }]);
    expect(rendered).toBe(22);
    // A slash in a number would otherwise look like a folder.
    expect(rows.attachments![0].file_name).toMatch(/^Invoice_INV-0_rendered-for-export_\d{4}-\d\d-\d\d\.pdf$/);
    expect(notes.map(note => [note.code, note.count, note.names])).toEqual([['INVOICE_PDFS_RENDERED', 22, undefined], ['INVOICE_PDF_MISSING', undefined, ['INV/4']]]);
  });

  it('stops at a cancellation between two batches', async () => {
    let checks = 0;
    await expect(render(40, { signals: { assertNotCancelled: () => { if (++checks === 3) throw new WorkspaceExportCancelledError(); } } })).rejects.toThrow(WorkspaceExportCancelledError);
    expect(await readdir(directory)).toHaveLength(20);
  });

  it('ends with the signal, not with a missing PDF, when a batch is aborted', async () => {
    const ended = new AbortController();
    await expect(render(10, { signals: { abortSignal: ended.signal }, onBatch: () => { ended.abort(new WorkspaceExportCancelledError()); throw new Error('socket closed'); } })).rejects.toThrow(WorkspaceExportCancelledError);
  });

  it('stops after ten failures in a row and lists the rest', async () => {
    const broken = await render(35, { fails: () => true });
    expect(broken.batches).toHaveLength(1);
    expect(broken).toMatchObject({ rendered: 0, missing: 35 });
    // Nine in a row are the invoices' own.
    expect(await render(35, { fails: index => index % 10 !== 0 })).toMatchObject({ rendered: 4, missing: 31 });
  });

  it('starts nothing once its time is up', async () => {
    vi.stubEnv('TENANT_EXPORT_PDF_MINUTES', '0');
    expect(await render(5)).toMatchObject({ batches: [], rendered: 0, missing: 5 });
    expect([exportPdfMinutes(''), exportPdfMinutes('15'), exportPdfMinutes('soon')]).toEqual([60, 15, 60]);
  });

  it('keeps what fits when the package is full', async () => {
    const { batches, rendered, missing } = await render(30, { ceiling: 13 * BYTES });
    expect(batches).toHaveLength(2);
    expect({ rendered, missing }).toEqual({ rendered: 13, missing: 17 });
  });

  it('takes no PDF of an invoice that was reopened after the snapshot', async () => {
    world.reopened.add('1');
    expect(await render(3)).toMatchObject({ rendered: 2, missing: 1 });
  });

  it('states every invoice when nobody can render', async () => {
    expect(await render(12, { renderer: false })).toMatchObject({ batches: [], missing: 12 });
  });
});

describe('the renderer of this process', () => {
  const ask = (invoiceIds: string[], signal?: AbortSignal) => directInvoicePdfExportRenderer.render({ tenant: 'tenant', userId: 'user', exportJobId: 'export', attempt: 1, invoiceIds, directory, signal });

  it('renders a few at a time, over all exports together', async () => {
    let running = 0, most = 0;
    world.generatePDF.mockImplementation(async ({ invoiceId }: { invoiceId: string }) => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running -= 1;
      return Buffer.from(`%PDF ${invoiceId}`);
    });
    const [first] = await Promise.all([ask(['a', 'b', 'c', 'd']), ask(['e', 'f', 'g'])]);
    expect(most).toBe(2);
    expect(first.map(result => result.invoiceId)).toEqual(['a', 'b', 'c', 'd']);
    const [result] = first as Array<{ path: string; size: number }>;
    expect(await readFile(result.path, 'utf8')).toBe('%PDF a');
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
    expect(['', '0', '3', '99', 'many'].map(value => exportPdfConcurrency(value))).toEqual([2, 1, 3, 4, 2]);
  });

  it('turns a failure and a page that never finishes into a result', async () => {
    vi.useFakeTimers();
    world.generatePDF.mockImplementation(({ invoiceId }: { invoiceId: string }) => invoiceId === 'broken' ? Promise.reject(new Error('no template')) : new Promise(() => {}));
    const results = ask(['broken', 'hanging']);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await results).toEqual([{ invoiceId: 'broken', error: 'no template' }, { invoiceId: 'hanging', error: expect.stringContaining('90 seconds') }]);
  });

  it('gives up its waiting renders when the export ends', async () => {
    const ended = new AbortController();
    world.generatePDF.mockImplementation(() => new Promise(() => {}));
    const results = ask(['a', 'b', 'c', 'd'], ended.signal);
    ended.abort(new WorkspaceExportCancelledError());
    await expect(results).rejects.toThrow(WorkspaceExportCancelledError);
    world.generatePDF.mockResolvedValue(Buffer.from('%PDF'));
    expect(await ask(['next'])).toEqual([expect.objectContaining({ size: 4 })]);
  });
});
