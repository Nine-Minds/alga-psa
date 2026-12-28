import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getConnection, tenantDb } from '@alga-psa/db';
import { getEventBus } from '@alga-psa/event-bus';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import {
  TENANT_EXPORT_INVOICE_PDF_ARTIFACT,
  TENANT_EXPORT_INVOICE_PDFS_JOB,
  type TenantExportInvoicePdfsJobData,
} from '@alga-psa/jobs/lib/migrations/types';
import {
  registerInvoicePdfExportRenderer,
  type InvoicePdfExportRenderer,
  type InvoicePdfExportRequest,
  type InvoicePdfExportResult,
} from '@alga-psa/shared/lib/invoicePdfExport';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { StorageService } from '@alga-psa/storage/StorageService';

/** How long the server may start renders of one batch, and how long the last of them may take to arrive. */
const START_WINDOW_MS = 4 * 60 * 1000;
const LAST_RENDER_MS = 2 * 60 * 1000;
/** A server that was replaced mid-batch never answers. What it had not delivered is asked for once more. */
const ATTEMPTS = 2;

/** Ask the server for a batch; false when it did not answer in time. Any answer counts, as storage tells what was made. */
async function requestBatch(request: InvoicePdfExportRequest, invoiceIds: readonly string[]): Promise<boolean> {
  const eventBus = getEventBus();
  const replyTo = randomUUID();
  await eventBus.beginRequest(replyTo, Math.ceil((START_WINDOW_MS + LAST_RENDER_MS) / 1000) + 120);
  try {
    const data: TenantExportInvoicePdfsJobData = {
      tenantId: request.tenant, userId: request.userId, exportJobId: request.exportJobId, attempt: request.attempt,
      invoiceIds: [...invoiceIds], replyTo, deadlineAt: new Date(Date.now() + START_WINDOW_MS).toISOString(),
    };
    await publishEvent({
      eventType: 'MAINTENANCE_JOB_REQUESTED',
      payload: { tenantId: request.tenant, occurredAt: new Date().toISOString(), jobName: TENANT_EXPORT_INVOICE_PDFS_JOB, data: { ...data } },
    }, { strict: true });
    const { signal } = request;
    let stop: (() => void) | undefined;
    try {
      await Promise.race([
        eventBus.waitForRequest(replyTo, START_WINDOW_MS + LAST_RENDER_MS),
        new Promise<never>((_resolve, reject) => {
          stop = () => reject(signal!.reason);
          if (signal?.aborted) stop();
          else signal?.addEventListener('abort', stop, { once: true });
        }),
      ]);
    } finally {
      if (stop) signal?.removeEventListener('abort', stop);
    }
    return true;
  } catch (error) {
    await eventBus.clearRequest(replyTo);
    request.signal?.throwIfAborted();
    console.warn('[tenant-export] the server did not finish a batch of invoice PDFs', error);
    return !(error instanceof Error && error.message.startsWith('Timed out'));
  }
}

/** Copy what the server stored for these invoices into the export's directory, and delete it from storage. */
async function collect(request: InvoicePdfExportRequest, invoiceIds: readonly string[], results: Map<string, InvoicePdfExportResult>): Promise<void> {
  const { tenant, userId, exportJobId, attempt, directory, signal } = request;
  const files = await tenantDb(await getConnection(tenant), tenant).table('external_files').where({ is_deleted: false })
    .whereRaw(`metadata ->> 'alga_artifact' = 'tenant-export' AND metadata ->> 'artifact_kind' = ?`, [TENANT_EXPORT_INVOICE_PDF_ARTIFACT])
    .whereRaw(`metadata ->> 'export_job_id' = ? AND metadata ->> 'attempt' = ?`, [exportJobId, String(attempt)])
    .whereRaw(`metadata ->> 'invoice_id' = ANY(?)`, [[...invoiceIds]])
    .select('file_id', 'storage_path', 'metadata');
  const provider = files.length ? await StorageProviderFactory.createProvider() : undefined;
  for (const file of files) {
    const invoiceId = String((typeof file.metadata === 'string' ? JSON.parse(file.metadata) : file.metadata).invoice_id);
    if (!results.has(invoiceId)) {
      const path = join(directory, `invoice-pdf-${invoiceId}.pdf`), hash = createHash('sha256');
      let size = 0;
      try {
        await pipeline(await provider!.getReadStream(String(file.storage_path)), new Transform({ transform(chunk, _encoding, callback) {
          size += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        } }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
        results.set(invoiceId, { invoiceId, path, size, sha256: hash.digest('hex') });
      } catch (error) {
        await rm(path, { force: true });
        signal?.throwIfAborted();
        console.warn('[tenant-export] could not read the rendered PDF of invoice %s', invoiceId, error);
      }
    }
    // It keeps its marker if this fails, and goes when the export expires.
    await StorageService.deleteSystemArtifact(tenant, String(file.file_id), userId)
      .catch(error => console.warn('[tenant-export] could not delete a rendered invoice PDF', error));
  }
}

export const forwardingInvoicePdfExportRenderer: InvoicePdfExportRenderer = {
  async render(request) {
    const results = new Map<string, InvoicePdfExportResult>();
    for (let attempt = 1, answered = false; !answered && attempt <= ATTEMPTS; attempt += 1) {
      const wanted = request.invoiceIds.filter(id => !results.has(id));
      if (!wanted.length) break;
      answered = await requestBatch(request, wanted);
      await collect(request, wanted, results);
    }
    return request.invoiceIds.map(invoiceId => results.get(invoiceId) ?? { invoiceId, error: 'The application server returned no PDF' });
  },
};

export const registerForwardedInvoicePdfExport = (): void => registerInvoicePdfExportRenderer(forwardingInvoicePdfExportRenderer);
