'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { calculateQuoteDraftTax } from '../../../actions/quoteActions';
import type { QuoteDraftTaxInput, QuoteDraftTaxResult } from '../../../services/quoteCalculationService';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toDraftTaxItem, type DraftQuoteItem } from './quoteLineItemDraft';

export const QUOTE_DRAFT_TAX_DEBOUNCE_MS = 400;

export interface UseQuoteDraftTaxParams {
  items: DraftQuoteItem[];
  clientId?: string | null;
  quoteId?: string | null;
  quoteDate?: string | null;
  currencyCode?: string | null;
  /** Skip the server call (e.g. while the form is still loading). */
  enabled?: boolean;
  /**
   * What the figures are for. A result or error is only returned to the scope
   * that asked for it, and changing scope asks again.
   */
  scope?: string;
}

export interface UseQuoteDraftTaxState {
  /** The engine's last result; null until the first one arrives. Never client-computed. */
  result: QuoteDraftTaxResult | null;
  /**
   * True from an edit until its response lands, the render of the edit included.
   * While true, `result` and `error` still belong to earlier input.
   */
  isLoading: boolean;
  error: string | null;
}

const IDLE: UseQuoteDraftTaxState = { result: null, isLoading: false, error: null };

/**
 * The editor's tax and totals, asked of the server's tax engine whenever the
 * line items change (debounced). While a request is in flight the previous
 * result stays in `result` and `isLoading` is true; the browser never works
 * out tax itself. A response that a newer edit has superseded is dropped.
 */
export function useQuoteDraftTax({
  items,
  clientId,
  quoteId,
  quoteDate,
  currencyCode,
  enabled = true,
  scope = '',
}: UseQuoteDraftTaxParams): UseQuoteDraftTaxState {
  // `settledKey` is the input the last response answered.
  const [state, setState] = useState<UseQuoteDraftTaxState & { scope: string; settledKey?: string }>({ ...IDLE, scope });
  const latestRequest = useRef(0);

  const input = useMemo<QuoteDraftTaxInput>(
    () => ({
      client_id: clientId || null,
      quote_id: quoteId || null,
      quote_date: quoteDate || null,
      currency_code: currencyCode || null,
      items: items.map(toDraftTaxItem),
    }),
    [items, clientId, quoteId, quoteDate, currencyCode],
  );
  const inputKey = useMemo(() => JSON.stringify(input), [input]);

  useEffect(() => {
    // Also supersedes a request already on its way.
    const requestId = ++latestRequest.current;
    if (!enabled) {
      setState({ ...IDLE, scope });
      return;
    }
    setState((current) => ({ ...(current.scope === scope ? current : IDLE), scope, isLoading: true }));
    const handle = setTimeout(async () => {
      try {
        const response = await calculateQuoteDraftTax(JSON.parse(inputKey) as QuoteDraftTaxInput);
        if (requestId !== latestRequest.current) return;
        if (isActionPermissionError(response) || isActionMessageError(response)) {
          setState((current) => ({ ...current, isLoading: false, error: 'Failed to calculate tax', settledKey: inputKey }));
          return;
        }
        setState({ result: response, isLoading: false, error: null, scope, settledKey: inputKey });
      } catch (error) {
        if (requestId !== latestRequest.current) return;
        setState((current) => ({
          ...current,
          isLoading: false,
          settledKey: inputKey,
          error: error instanceof Error ? error.message : 'Failed to calculate tax',
        }));
      }
    }, QUOTE_DRAFT_TAX_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [inputKey, enabled, scope]);

  // The effect has not caught up on the render that turns it off or changes scope.
  if (!enabled) return IDLE;
  if (state.scope !== scope) return { ...IDLE, isLoading: true };
  // The effect also runs after the render that changes the input.
  return { result: state.result, isLoading: state.isLoading || state.settledKey !== inputKey, error: state.error };
}
