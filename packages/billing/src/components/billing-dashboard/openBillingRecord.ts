import type { BillingTabValue } from './billingTabsConfig';

type Params = Pick<URLSearchParams, 'get' | 'has'> | null | undefined;

/** The quote form (quote or quote template) stands in place of the quote lists. */
export function isQuoteFormOpen(params: Params): boolean {
  const quoteId = params?.get('quoteId');
  const mode = params?.get('mode');
  return quoteId === 'new' || Boolean(quoteId && (mode === 'edit' || mode === 'detail'));
}

/** A contract, quote or quote template is open: its own first row names the page, not the list's. */
export function isBillingRecordOpen(tab: BillingTabValue, params: Params): boolean {
  if (tab === 'client-contracts') return Boolean(params?.has('contractId') || params?.has('clientContractId'));
  return tab === 'quotes' && isQuoteFormOpen(params);
}
