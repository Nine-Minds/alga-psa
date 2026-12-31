import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import logger from '@alga-psa/core/logger';
import { getConnection } from '@alga-psa/db';
import { getEventBus } from '@alga-psa/event-bus';
import { createAmpTemporaryDirectory } from '@alga-psa/migration-sdk';
import { StorageService } from '@alga-psa/storage/StorageService';
import { withFileUploadTransaction } from '@alga-psa/storage/fileUploadTransaction';
import { tenantExportArtifactMetadata } from '@alga-psa/storage/productArtifacts';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import { TENANT_EXPORT_INVOICE_PDF_ARTIFACT, type TenantExportInvoicePdfsJobData } from '@alga-psa/jobs/lib/migrations/types';
import type { BaseJobData } from '../interfaces';

export type TenantExportInvoicePdfJobData = TenantExportInvoicePdfsJobData & BaseJobData;

/**
 * Renders a batch of invoice PDFs for an export the Temporal worker runs, and leaves them in storage for it.
 * An invoice that cannot be rendered leaves nothing behind, which is how the worker knows.
 */
export async function renderInvoicePdfsForExport(data: TenantExportInvoicePdfsJobData): Promise<void> {
  const { tenantId: tenant, userId, exportJobId, attempt, invoiceIds } = data;
  const { directInvoicePdfExportRenderer: renderer, exportPdfConcurrency } = await import('@alga-psa/billing/services/invoicePdfExportRenderer');
  const knex = await getConnection(tenant);
  const repository = new TenantExportJobRepository(knex, tenant, attempt);
  // A cancelled or superseded export takes nothing any more, and would never delete what it is given.
  const wanted = async () => await repository.attemptStatus(exportJobId) === 'live';
  const directory = createAmpTemporaryDirectory('package');
  try {
    const step = exportPdfConcurrency();
    for (let offset = 0; offset < invoiceIds.length; offset += step) {
      if (Date.now() >= Date.parse(data.deadlineAt) || !await wanted()) return;
      const results = await renderer.render({ tenant, userId, exportJobId, attempt, invoiceIds: invoiceIds.slice(offset, offset + step), directory });
      if (!await wanted()) return;
      for (const result of results) {
        if ('error' in result) continue;
        await withFileUploadTransaction(knex, tenant, async () => {
          const file = await StorageService.uploadStream(tenant, createReadStream(result.path), `${result.invoiceId}.pdf`, {
            mime_type: 'application/pdf', uploaded_by_id: userId, size: result.size, origin: 'system-artifact',
            metadata: { ...tenantExportArtifactMetadata({ exportJobId, kind: TENANT_EXPORT_INVOICE_PDF_ARTIFACT }), attempt: String(attempt), invoice_id: result.invoiceId },
          });
          return { value: undefined, fileIds: [file.file_id] };
        });
        await rm(result.path, { force: true });
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Accepts the batch and answers the worker itself when it is done. The event bus handles one message at a time and
 * hands a message out again after 30 seconds, so a handler that waited for the browser would hold up every other
 * event of this server and have the same batch rendered by the next one too.
 */
export async function tenantExportInvoicePdfHandler(data: TenantExportInvoicePdfJobData): Promise<void> {
  void renderInvoicePdfsForExport(data)
    .then(() => ({ success: true as const }), error => {
      logger.error('[tenant-export] a batch of invoice PDFs failed', { tenantId: data.tenantId, exportJobId: data.exportJobId, error });
      return { success: false as const, error: error instanceof Error ? error.message : String(error) };
    })
    .then(result => getEventBus().completeRequest(data.replyTo, result))
    .catch(error => logger.error('[tenant-export] could not answer the export worker', { exportJobId: data.exportJobId, error }));
}
