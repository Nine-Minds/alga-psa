import { tenantDb } from '@alga-psa/db';
import type { IQuote } from '@alga-psa/types';
import type { Knex } from 'knex';
import { QUOTE_EDITABLE_STATUSES } from './quoteStatusTransitions';

export function assertQuoteContentEditable(quote: Pick<IQuote, 'status' | 'is_template'>): void {
  if (!(quote.is_template && quote.status == null) && !QUOTE_EDITABLE_STATUSES.has(quote.status ?? '')) {
    throw new Error('Quote content can only be edited in draft status');
  }
}

export async function lockEditableQuote(trx: Knex.Transaction, tenant: string, quoteId: string) {
  const quote = await tenantDb(trx, tenant).table<IQuote>('quotes').where({ quote_id: quoteId }).forUpdate().first();
  if (!quote) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  assertQuoteContentEditable(quote);
  return quote;
}

export async function assertQuoteItemLocation(
  trx: Knex.Transaction, tenant: string, clientId: string | null | undefined, locationId: string | null | undefined,
): Promise<void> {
  if (!locationId) return;
  const location = clientId && await tenantDb(trx, tenant).table('client_locations')
    .where({ client_id: clientId, location_id: locationId }).forShare().first('location_id');
  if (!location) throw new Error('Quote item location_id must belong to the quote client');
}

const lifecycleFields = new Set([
  'status', 'updated_by', 'archived_at', 'sent_at', 'viewed_at', 'accepted_at',
  'accepted_by', 'rejection_reason', 'rejected_at', 'rejected_by', 'cancelled_at', 'expired_at', 'converted_at',
  'converted_contract_id', 'converted_invoice_id', 'converted_sales_order_id',
]);

export async function prepareQuoteHeaderPatch(
  trx: Knex.Transaction, tenant: string, existing: IQuote, input: Partial<IQuote>,
  { releasesLineSites = false }: { releasesLineSites?: boolean } = {},
) {
  const { created_by: _createdBy, created_at: _createdAt, ...patch } = input;
  const contentChanged = Object.keys(patch).some((field) => !lifecycleFields.has(field));
  if (!patch.status || contentChanged) assertQuoteContentEditable(existing);
  if (patch.is_template !== undefined && patch.is_template !== existing.is_template) {
    throw new Error('Quote template classification cannot be changed');
  }
  if (patch.client_id !== undefined && patch.client_id !== existing.client_id) {
    if (existing.opportunity_id) throw new Error('Unlink the opportunity before changing the quote client');
    // A writer that does not clear the old client's sites itself must refuse to strand them.
    if (!releasesLineSites) {
      const locationIds = await tenantDb(trx, tenant).table('quote_items')
        .where({ quote_id: existing.quote_id }).whereNotNull('location_id').distinct('location_id')
        .pluck('location_id') as string[];
      for (const id of locationIds) await assertQuoteItemLocation(trx, tenant, patch.client_id, id);
    }
  }
  return { patch, contentChanged };
}
