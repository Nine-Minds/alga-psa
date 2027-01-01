import type { BillingTabValue } from './billingTabsConfig';

type Params = Pick<URLSearchParams, 'get' | 'has'> | null | undefined;

/** The quote form (quote or quote template) stands in place of the quote lists. */
export function isQuoteFormOpen(params: Params): boolean {
  const quoteId = params?.get('quoteId');
  const mode = params?.get('mode');
  return quoteId === 'new' || Boolean(quoteId && (mode === 'edit' || mode === 'detail'));
}

/** A contract, quote, template, preset or layout is open: its own first row names the page, not the list's. */
export function isBillingRecordOpen(tab: BillingTabValue, params: Params): boolean {
  switch (tab) {
    case 'client-contracts':
      return Boolean(params?.has('contractId') || params?.has('clientContractId'));
    case 'contract-templates':
      return Boolean(params?.has('contractId'));
    case 'contract-lines':
      return Boolean(params?.get('presetId'));
    case 'invoice-templates':
      return Boolean(params?.get('templateId'));
    case 'quote-templates':
      return Boolean(params?.get('templateId') || params?.get('standardCode'));
    case 'quotes':
      return isQuoteFormOpen(params);
    default:
      return false;
  }
}
