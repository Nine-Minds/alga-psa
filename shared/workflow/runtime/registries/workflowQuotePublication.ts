import type { IQuote } from '@alga-psa/types';
import type { Knex } from 'knex';

type QuotePublicationHook = (trx: Knex.Transaction, quote: IQuote) => Promise<void>;
let publicationHook: QuotePublicationHook | undefined;

export function registerWorkflowQuotePublication(hook: QuotePublicationHook): void {
  publicationHook = hook;
}

export async function recordWorkflowQuotePublication(trx: Knex.Transaction, quote: IQuote): Promise<void> {
  if (!quote.opportunity_id) return;
  if (!publicationHook) throw new Error('Workflow quote publication hook is unavailable');
  await publicationHook(trx, quote);
}
