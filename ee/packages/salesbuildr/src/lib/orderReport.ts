/** Tell Salesbuildr what became of each order; its quote page shows the state and the reason. */
import type { Knex } from 'knex';
import type { SalesbuildrClient } from './client';
import { externalIdFor, type SalesbuildrError, type SalesbuildrOrderCode, type SalesbuildrPhaseResult } from './contracts';
import { pageUnreported, updateInbound, type InboundRecord } from './inbound';
import type { LinkScope } from './links';
import { payloadHash } from './payloads';
import type { SalesbuildrIntegration } from './repository';

/** English, like every text an integration writes into a Salesbuildr quote. */
const REASONS: Partial<Record<SalesbuildrOrderCode, string>> = {
  unknown_company: 'The company is not linked to an AlgaPSA client.',
  unknown_product: 'A product is not linked to an AlgaPSA product.',
  fractional_quantity: 'A line has a quantity that is not a whole number.',
  invalid_price: 'A line has no usable price.',
  unknown_term: 'A line has a billing term that the order import does not support.',
  recurring_free_text: 'A recurring line is not a product from the catalog.',
  no_lines: 'The quote has no lines.',
  ambiguous_product: 'A product fits more than one AlgaPSA product.',
  unsupported_currency: 'AlgaPSA does not support the currency.',
  currency_conflict: 'The opportunity has an accepted quote in another currency.',
};

function report(record: InboundRecord): { state: 'ok' | 'error'; error: string; externalIdentifier: string } {
  const quoteId = record.result?.quote_id;
  if (record.status === 'imported') return { state: 'ok', error: '', externalIdentifier: quoteId ? externalIdFor(quoteId) : '' };
  const reason = (record.error && REASONS[record.error.code]) ?? 'The order could not be imported.';
  return {
    state: 'error', externalIdentifier: quoteId ? externalIdFor(quoteId) : '',
    error: `AlgaPSA: ${reason}${record.error?.detail ? ` (${record.error.detail})` : ''}`.slice(0, 500),
  };
}

export async function reportOrders(context: {
  knex: Knex; scope: LinkScope; integration: SalesbuildrIntegration; client: SalesbuildrClient; result: SalesbuildrPhaseResult;
  checkpoint: () => void; isRunLevel: (error: unknown) => boolean;
}): Promise<boolean> {
  const { knex, scope, client, result } = context;
  if (!context.integration.settings.intake.enabled) return false;
  for (let cursor: string | null = null; ;) {
    const page: InboundRecord[] = await pageUnreported(knex, scope, cursor);
    if (page.length === 0) return true;
    for (const record of page) {
      const body = report(record);
      context.checkpoint();
      result.checked += 1;
      try {
        await client.reportQuoteState(record.externalId, body);
        result.pushed += 1;
      } catch (error) {
        if (context.isRunLevel(error)) throw error;
        result.failed += 1;
        // Only an outage is worth another try; the order itself is not affected.
        if ((error as SalesbuildrError).retryable) continue;
      }
      await updateInbound(knex, scope, 'quote', record.externalId, { reportedHash: payloadHash(body) });
    }
    cursor = page[page.length - 1].externalId;
  }
}
