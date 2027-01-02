import type { IQuote, IQuoteItem } from '@alga-psa/types';
import type { PartialBlock } from '@blocknote/core';
import { flattenBlockContentToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import type { QuoteDraftRowTax } from '../../../services/quoteCalculationService';
import { buildQuoteItemWritePayload, type DraftQuoteItem } from './quoteLineItemDraft';

/**
 * What the quote editor shows for a saved quote, and how it tells whether the
 * form still matches it. The saved figures are read as stored, never worked out.
 */

/** The header figures in minor units. Absent when the user may not read them. */
export interface SavedQuoteTotals {
  subtotal?: number;
  discount_total?: number;
  tax?: number;
  total_amount?: number;
}

// Amounts can arrive as text. A missing one must stay missing, not become 0.
const savedAmount = (value: unknown): number | undefined =>
  value === null || value === undefined ? undefined : Number(value);

export const savedQuoteTotals = (quote: IQuote): SavedQuoteTotals => ({
  subtotal: savedAmount(quote.subtotal),
  discount_total: savedAmount(quote.discount_total),
  tax: savedAmount(quote.tax),
  total_amount: savedAmount(quote.total_amount),
});

export type SavedTotalComparison = 'same' | 'different' | 'hidden';

export interface ShownPreviewTotal {
  /** Preview total in minor units; undefined when unavailable (failed, loading, or hidden). */
  amount: number | undefined;
  /** Currency code shown alongside the preview total. */
  currencyCode: string;
  /** True when the preview total rests on a hidden price. */
  isHidden?: boolean;
  /** True while the preview calculation is still in flight. */
  isLoading?: boolean;
  /** True when the preview calculation failed. */
  failed?: boolean;
}

/**
 * Compares the quote returned by a save against the preview total shown in the
 * unsaved-changes dialog before saving.
 */
export function compareSavedTotalWithPreview(
  savedQuote: IQuote,
  shown: ShownPreviewTotal,
): SavedTotalComparison {
  const storedTotal = savedQuoteTotals(savedQuote).total_amount;
  if (storedTotal === undefined || Number.isNaN(storedTotal)) {
    return 'hidden';
  }
  if (shown.isHidden || shown.isLoading || shown.failed || shown.amount === undefined) {
    return 'different';
  }
  const storedCurrency = savedQuote.currency_code || '';
  if (storedTotal === shown.amount && storedCurrency === shown.currencyCode) {
    return 'same';
  }
  return 'different';
}

/** The saved per-line tax, keyed the way the line editor looks rows up. */
export const savedRowTaxById = (items: IQuoteItem[]): Record<string, QuoteDraftRowTax> =>
  Object.fromEntries(items.filter((item) => !item.is_discount).map((item) => [item.quote_item_id, {
    taxAmount: Number(item.tax_amount ?? 0),
    taxPercentage: Number(item.tax_rate ?? 0),
    taxRegion: item.tax_region ?? null,
    taxUnresolved: item.tax_unresolved === true,
  }]));

export const hasTermsContent = (blocks: PartialBlock[]): boolean =>
  flattenBlockContentToPlainText(blocks).trim().length > 0;

/** Everything the editor holds that a save sends. */
export interface QuoteEditorDraft {
  form: {
    client_id: string;
    contact_id: string;
    title: string;
    description: string;
    quote_date: string;
    valid_until: string;
    po_number: string;
    recurring_section_title: string;
    onetime_section_title: string;
    client_notes: string;
    terms_and_conditions: string;
    currency_code: string;
  };
  termsBlock: PartialBlock[];
  items: DraftQuoteItem[];
  documentTemplateId: string;
  isTemplate: boolean;
}

export const buildQuoteHeaderPayload = ({ form, termsBlock, documentTemplateId, isTemplate }: QuoteEditorDraft) => ({
  client_id: form.client_id || null,
  contact_id: form.contact_id || null,
  title: form.title,
  description: form.description || null,
  quote_date: form.quote_date || null,
  valid_until: form.valid_until || null,
  po_number: form.po_number || null,
  recurring_section_title: form.recurring_section_title.trim() || null,
  onetime_section_title: form.onetime_section_title.trim() || null,
  client_notes: form.client_notes || null,
  terms_and_conditions: form.terms_and_conditions || null,
  terms_and_conditions_block: hasTermsContent(termsBlock) ? termsBlock : null,
  subtotal: 0,
  discount_total: 0,
  tax: 0,
  total_amount: 0,
  currency_code: form.currency_code,
  is_template: isTemplate,
  template_id: documentTemplateId || null,
});

/** The lines of an edit save, in order. */
export const buildQuoteSaveItems = (items: DraftQuoteItem[]) =>
  items.map((item) => ({
    ...buildQuoteItemWritePayload(item, item.applies_to_item_id ?? null),
    ...(item.quote_item_id ? { quote_item_id: item.quote_item_id } : { service_id: item.service_id ?? null }),
    local_id: item.local_id,
  }));

// The terms editor rewrites blocks in its own shape: it adds ids, default
// styling, empty child lists and a trailing blank paragraph. Stored JSON does not
// keep key order either.
const isEditorDefault = (key: string, value: unknown): boolean =>
  key === 'id'
  || (key === 'textAlignment' && value === 'left')
  || ((key === 'textColor' || key === 'backgroundColor') && value === 'default')
  || ((key === 'children' || key === 'props') && Object.keys(value as object).length === 0);

const comparableTerms = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const comparable = value.map(comparableTerms);
    while (comparable.length > 0 && isBlankParagraph(comparable[comparable.length - 1])) comparable.pop();
    return comparable;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, comparableTerms(entry)] as const)
      .filter(([key, entry]) => !isEditorDefault(key, entry)),
  );
};

const isBlankParagraph = (block: unknown): boolean => {
  const { type, content, children } = (block ?? {}) as { type?: string; content?: unknown[]; children?: unknown[] };
  return type === 'paragraph' && !content?.length && !children?.length;
};

/**
 * A stable string for what saving the draft would send. A line with no location
 * counts as sitting at the client's default one, because the editor fills that
 * in by itself when a quote is opened.
 */
export function quoteDraftFingerprint(draft: QuoteEditorDraft, defaultLocationId: string | null): string {
  const header = buildQuoteHeaderPayload(draft);
  const hasTerms = header.terms_and_conditions_block !== null;
  return JSON.stringify({
    header: {
      ...header,
      // With blocks present the text is derived from them.
      terms_and_conditions: hasTerms ? null : (header.terms_and_conditions?.trim() || null),
      terms_and_conditions_block: hasTerms ? comparableTerms(header.terms_and_conditions_block) : null,
    },
    items: buildQuoteSaveItems(draft.items).map((item) => ({
      ...item,
      location_id: item.location_id ?? (item.is_discount ? null : defaultLocationId),
    })),
  });
}
