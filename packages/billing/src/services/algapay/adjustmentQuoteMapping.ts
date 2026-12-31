import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { z } from 'zod';
import type { CustomAdjustmentMapping } from '../../lib/invoiceAdjustmentAllocation';

const code = z.string().trim().min(1).max(255);
const preferences = z.object({
  adjustment_quote_mapping: z.object({
    adjustmentItemId: z.string().uuid(),
    lines: z.array(z.object({
      lineId: z.string().uuid(),
      revenueAccountId: code,
      taxTreatment: z.enum(['original', 'exempt']),
      taxes: z.array(z.object({ taxId: code, taxCode: code }).strict()).optional(),
    }).strict()),
  }).strict(),
});

/**
 * Read the approved invoice mapping from stored AlgaPay preferences.
 * The quote engine checks each contributing line and tax component against the finalized snapshot.
 */
export async function readAlgaPayAdjustmentQuoteMapping(
  trx: Knex.Transaction, tenant: string, invoiceId: string,
): Promise<CustomAdjustmentMapping | undefined> {
  const db = tenantDb(trx, tenant);
  const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first('algapay_preferences');
  const parsed = preferences.safeParse(invoice?.algapay_preferences);
  if (!parsed.success) return undefined;

  const mapping = parsed.data.adjustment_quote_mapping;
  const item = await db.table('service_catalog').where({
    service_id: mapping.adjustmentItemId,
    is_active: true,
  }).first('service_id');
  if (item) return mapping;
  return undefined;
}
