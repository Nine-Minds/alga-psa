import type {
  AccountingExportBatch,
  AccountingExportDeliveryResult,
} from '@alga-psa/types';
import type { CreateExportBatchInput } from './repositories/accountingExportRepository';
import { normalizeCreateBatchFilters } from './lib/accountingExportBatchFilters';
import { AccountingExportInvoiceSelector } from './services/accountingExportInvoiceSelector';
import { AccountingExportService } from './services/accountingExportService';
export { enqueueVendorBillAutoExport } from './services/accountingSync/syncProducers';

/**
 * Create an export from a trusted server context with a verified actor.
 * Use null for an automated batch with no user attribution.
 */
export async function createAccountingExportBatchInternal(
  input: CreateExportBatchInput,
  tenantId: string,
  actorUserId: string | null
): Promise<AccountingExportBatch> {
  const selector = await AccountingExportInvoiceSelector.createForTenant(tenantId);
  const filters = normalizeCreateBatchFilters(input.filters);
  const { batch } = await selector.createBatchFromFilters({
    adapterType: input.adapter_type,
    targetRealm: input.target_realm ?? null,
    notes: input.notes ?? null,
    createdBy: actorUserId,
    filters,
  });
  return batch;
}

export async function executeAccountingExportBatch(
  batchId: string,
  tenantId: string
): Promise<AccountingExportDeliveryResult> {
  const service = await AccountingExportService.createForTenant(tenantId);
  return service.executeBatch(batchId);
}
