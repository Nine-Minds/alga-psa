import { globalSlot } from '@alga-psa/core/globalSlot';
import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';

/**
 * Queues the accounting export of a newly opened vendor bill. Billing owns the implementation and
 * already depends on this package, so the server registers it here at startup
 * (server/src/lib/initializeApp.ts).
 */
export type VendorBillAutoExporter = (knex: Knex, tenant: string, billId: string) => Promise<void>;

const store = globalSlot<{ enqueue: VendorBillAutoExporter | null }>(
  'alga.inventory.vendorBillAutoExporter',
  () => ({ enqueue: null }),
);

export function registerVendorBillAutoExporter(enqueue: VendorBillAutoExporter): void {
  store().enqueue = enqueue;
}

/** Never throws: the bill is already open, so an export problem must not fail the status change. */
export async function queueVendorBillAutoExport(knex: Knex, tenant: string, billId: string): Promise<void> {
  const { enqueue } = store();
  if (!enqueue) {
    logger.error('[inventory] Vendor bill auto-export is not registered; bill was not queued', { tenant, billId });
    return;
  }
  try {
    await enqueue(knex, tenant, billId);
  } catch (error) {
    logger.error('[inventory] Failed to queue vendor bill auto-export', { tenant, billId, error });
  }
}

/** Test seam: forget the registration. Never called by product code. */
export function clearVendorBillAutoExporterForTest(): void {
  store().enqueue = null;
}
