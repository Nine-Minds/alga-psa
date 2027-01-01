import type { Knex } from 'knex';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';

/**
 * Why a provider invoice's tax is not current, or null when it is. Fails closed:
 * only a calculated document from the invoice's own provider passes.
 */
export async function taxProviderFinalizationBlock(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  provider: string,
): Promise<string | null> {
  const document = await getTaxProviderDocument(knex, tenant, invoiceId);
  if (document?.provider === provider && document.status === 'calculated') return null;
  if (document?.status === 'failed' && document.lastError) {
    return `Cannot finalize: tax calculation failed. ${document.lastError}`;
  }
  return 'Cannot finalize: tax has not been calculated for this invoice yet.';
}
