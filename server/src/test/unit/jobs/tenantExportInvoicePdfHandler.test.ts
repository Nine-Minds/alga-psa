import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ attemptStatus: vi.fn(), attempts: [] as unknown[], render: vi.fn(), uploadStream: vi.fn(), completeRequest: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<typeof import('@alga-psa/db')>(), getConnection: async () => ({}) }));
vi.mock('@alga-psa/event-bus', () => ({ getEventBus: () => ({ completeRequest: mocks.completeRequest }) }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { uploadStream: mocks.uploadStream } }));
vi.mock('@alga-psa/storage/fileUploadTransaction', () => ({ withFileUploadTransaction: async (_knex: unknown, _tenant: string, run: () => Promise<{ value: unknown }>) => (await run()).value }));
vi.mock('@alga-psa/jobs/lib/migrations/tenantExportJob', () => ({ TenantExportJobRepository: class {
  constructor(_knex: unknown, _tenant: string, attempt: number) { mocks.attempts.push(attempt); }
  attemptStatus = mocks.attemptStatus;
} }));
vi.mock('@alga-psa/billing/services/invoicePdfExportRenderer', () => ({ directInvoicePdfExportRenderer: { render: mocks.render }, exportPdfConcurrency: () => 2 }));

import { renderInvoicePdfsForExport, tenantExportInvoicePdfHandler } from '@/lib/jobs/handlers/tenantExportInvoicePdfHandler';

const data = (overrides = {}) => ({ tenantId: 'tenant', userId: 'user', exportJobId: 'export', attempt: 3, invoiceIds: ['a', 'b', 'c'], replyTo: 'reply', deadlineAt: new Date(Date.now() + 60_000).toISOString(), ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attempts.length = 0;
  mocks.attemptStatus.mockResolvedValue('live');
  mocks.uploadStream.mockImplementation(async (_tenant: string, stream: AsyncIterable<Buffer>) => { for await (const _chunk of stream); return { file_id: 'file' }; });
  mocks.render.mockImplementation(async ({ invoiceIds, directory }: { invoiceIds: string[]; directory: string }) => Promise.all(invoiceIds.map(async invoiceId => {
    if (invoiceId === 'b') return { invoiceId, error: 'no template' };
    const path = join(directory, `${invoiceId}.pdf`);
    await writeFile(path, '%PDF');
    return { invoiceId, path, size: 4, sha256: '' };
  })));
});

describe('invoice PDFs for an export that runs in the worker', () => {
  it('stores what it renders under the marker of the export, and nothing for a failure', async () => {
    await renderInvoicePdfsForExport(data());
    expect(mocks.attempts).toEqual([3]);
    expect(mocks.render.mock.calls.map(([request]) => request.invoiceIds)).toEqual([['a', 'b'], ['c']]);
    expect(mocks.uploadStream.mock.calls.map(([, , , options]) => options)).toEqual(['a', 'c'].map(invoice_id => ({
      mime_type: 'application/pdf', uploaded_by_id: 'user', size: 4, origin: 'system-artifact',
      metadata: { alga_artifact: 'tenant-export', export_job_id: 'export', artifact_kind: 'invoice-pdf', attempt: '3', invoice_id },
    })));
  });

  it.each(['cancel_requested', 'lost'])('does nothing for an attempt that is %s', async status => {
    mocks.attemptStatus.mockResolvedValue(status);
    await renderInvoicePdfsForExport(data());
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it('stores nothing when the export ended while it was rendering', async () => {
    mocks.attemptStatus.mockResolvedValueOnce('live').mockResolvedValue('lost');
    await renderInvoicePdfsForExport(data());
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.uploadStream).not.toHaveBeenCalled();
  });

  it('starts nothing the worker no longer waits for', async () => {
    await renderInvoicePdfsForExport(data({ deadlineAt: new Date(Date.now() - 1).toISOString() }));
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it('frees the event bus at once and answers when the batch is done, also when it failed', async () => {
    let finish!: () => void;
    mocks.render.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
    await tenantExportInvoicePdfHandler(data({ invoiceIds: ['a'] }) as never);
    expect(mocks.completeRequest).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalled());
    finish();
    await vi.waitFor(() => expect(mocks.completeRequest).toHaveBeenCalledWith('reply', { success: true }));

    mocks.attemptStatus.mockRejectedValue(new Error('database gone'));
    await tenantExportInvoicePdfHandler(data() as never);
    await vi.waitFor(() => expect(mocks.completeRequest).toHaveBeenCalledWith('reply', { success: false, error: 'database gone' }));
  });
});
