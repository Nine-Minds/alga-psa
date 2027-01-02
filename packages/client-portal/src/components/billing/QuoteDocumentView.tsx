'use client';

/**
 * Pure, props-only renderer for a client-facing quote document.
 *
 * Shared by the authenticated client-portal quote page and the public
 * email-link quote review page. It performs no fetching, calls no server
 * actions and reads nothing from session or app context beyond i18n and the
 * currency/date formatters. Anything interactive (optional-item toggles,
 * accept/reject, banners, PDF buttons) is owned by the caller and fed in via
 * props or slots.
 */

import { UNASSIGNED_KEY } from './quoteLocationGroups';
import React, { useCallback } from 'react';
import {
  computeQuoteTotals,
  displayAddressField,
  displayCountry,
  isQuoteItemIncluded,
} from '@alga-psa/core';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Card } from '@alga-psa/ui/components/Card';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Download } from 'lucide-react';
import type { IQuoteItem, QuoteStatus, QuoteTermsBlockContent } from '@alga-psa/types';
import { useFormatQuoteStatus } from '@alga-psa/ui/hooks/useQuoteEnumOptions';
import { QuoteTermsContent, hasQuoteTermsContent } from '@alga-psa/ui/editor';
import type { ClientPortalLocationSummary } from '@alga-psa/client-portal/actions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { RecordHeading } from '@alga-psa/ui/components/RecordPage';

const STATUS_VARIANTS: Record<QuoteStatus, BadgeVariant> = {
  draft: 'warning',
  pending_approval: 'warning',
  approved: 'secondary',
  sent: 'secondary',
  accepted: 'success',
  rejected: 'error',
  expired: 'outline',
  converted: 'success',
  cancelled: 'outline',
  superseded: 'outline',
  archived: 'outline',
};

export type LocationGroup = {
  key: string;
  locationId: string | null;
  location: QuoteDocumentLocation | null;
  items: QuoteDocumentItem[];
};

export type QuoteDocumentItem = Pick<
  IQuoteItem,
  'description' | 'quantity' | 'unit_price' | 'total_price' | 'display_order' | 'is_optional' | 'is_selected' | 'is_discount' | 'tax_amount_if_included'
> & {
  /** Database ID for authenticated portal interactions, when available. */
  quote_item_id?: string;
  /** Page-local key for public documents. */
  publicRef?: string;
  location_id?: string | null;
  /** Page-local location join for public documents. */
  locationRef?: string | null;
};

export type QuoteDocumentLocation = Omit<ClientPortalLocationSummary, 'location_id'> & {
  location_id?: string;
  /** Page-local key for public documents. */
  publicRef?: string;
};

export { UNASSIGNED_KEY };

export function groupQuoteItemsByLocation(
  items: QuoteDocumentItem[],
  locations: QuoteDocumentLocation[],
): LocationGroup[] {
  const locationById = new Map<string, QuoteDocumentLocation>();
  for (const location of locations) {
    const ref = location.publicRef ?? location.location_id;
    if (ref) locationById.set(ref, location);
  }
  const order: string[] = [];
  const grouped = new Map<string, LocationGroup>();

  for (const item of items) {
    const id = item.locationRef ?? item.location_id ?? null;
    const key = id && id.trim().length > 0 ? id : UNASSIGNED_KEY;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        key,
        locationId: key === UNASSIGNED_KEY ? null : key,
        location: key === UNASSIGNED_KEY ? null : locationById.get(key) ?? null,
        items: [],
      };
      grouped.set(key, entry);
      order.push(key);
    }
    entry.items.push(item);
  }
  return order.map((key) => grouped.get(key)!);
}

export function distinctLocationCount(items: QuoteDocumentItem[]): number {
  const seen = new Set<string>();
  for (const item of items) {
    const ref = item.locationRef ?? item.location_id;
    if (ref) seen.add(ref);
  }
  return seen.size;
}

export function formatClientPortalLocationLines(location: QuoteDocumentLocation | null | undefined): string[] {
  if (!location) return [];
  const lines: string[] = [];
  for (const field of [location.address_line1, location.address_line2, location.address_line3]) {
    const trimmed = displayAddressField(field);
    if (trimmed) lines.push(trimmed);
  }
  const parts = [location.city, location.state_province, location.postal_code]
    .map(displayAddressField)
    .filter((v) => v.length > 0);
  if (parts.length > 0) lines.push(parts.join(', '));
  const country = displayCountry(location.country_name, location.country_code);
  if (country) lines.push(country);
  return lines;
}

/** The subset of a quote this view reads. Both IQuote and the public view model satisfy it. */
export interface QuoteDocumentQuote {
  quote_id?: string;
  quote_number?: string | null;
  title: string;
  description?: string | null;
  quote_date?: string | null;
  valid_until?: string | null;
  status?: QuoteStatus | null;
  po_number?: string | null;
  currency_code: string;
  client_notes?: string | null;
  terms_and_conditions?: string | null;
  terms_and_conditions_block?: QuoteTermsBlockContent | null;
}

export interface QuoteDocumentTotals {
  subtotal: number;
  discountTotal: number;
  tax: number;
  totalAmount: number;
}

export interface QuoteDocumentViewProps {
  quote: QuoteDocumentQuote;
  /** Items as they should be displayed (optional-item preview already applied). */
  items: QuoteDocumentItem[];
  locations: QuoteDocumentLocation[];
  /** Line pictures as embedded data, by `quote_item_id` or `publicRef`. Lines without one are absent. */
  images?: Record<string, string>;
  /** Totals to display, in minor units of `quote.currency_code`. */
  totals: QuoteDocumentTotals;
  /** Live optional-item preview, when the caller computed one. */
  preview?: ReturnType<typeof computeQuoteTotals> | null;
  /**
   * Optional-item selection. When `onSelectionToggle` is omitted no switches are
   * rendered (read-only document).
   */
  selection?: {
    canEdit: boolean;
    disabled?: boolean;
    previewUnavailable?: boolean;
    onToggle?: (quoteItemRef: string, checked: boolean) => void;
  };
  /** The back control of the page. With it the title row stands above the document, as on every record. */
  back?: React.ReactNode;
  /** Page actions, in the title row. */
  actions?: React.ReactNode;
  /** Same-origin href of the quote PDF; renders a download link in the header. */
  pdfHref?: string;
  /** Rendered at the top of the card body (e.g. an error banner). */
  topSlot?: React.ReactNode;
  /** Rendered after the totals (e.g. accept/reject controls and decision banners). */
  footerSlot?: React.ReactNode;
  termsId?: string;
}

const DOCUMENT_DATE_OPTIONS: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' };

export const QuoteDocumentView: React.FC<QuoteDocumentViewProps> = ({
  quote,
  items,
  locations,
  images = {},
  totals,
  preview = null,
  selection,
  back,
  actions,
  pdfHref,
  topSlot,
  footerSlot,
  termsId = 'client-portal-quote-terms-content',
}) => {
  const { t } = useTranslation('features/billing');
  const formatQuoteStatus = useFormatQuoteStatus();
  const { money } = useCurrencyFormat();

  // money() takes minor units and formats with the active locale; the currency
  // is always the quote's own.
  const formatCurrency = useCallback(
    (amountInCents: number, currencyCode?: string) => money(amountInCents, currencyCode),
    [money],
  );

  // quote_date / valid_until name a day (stored as midnight UTC), so they never
  // shift by the viewer's timezone. They are written with a named month, the
  // shape the reader's language owns: it reads right to any recipient whether
  // or not their country is on file, and matches the quote email.
  const { formatCalendarDate } = useFormatters();
  const formatDate = useCallback(
    (date: string | { toString(): string } | undefined | null) => {
      if (!date) return t('quotes.document.notAvailable', { defaultValue: 'N/A' });
      try {
        const dateStr = typeof date === 'string' ? date : date.toString();
        if (Number.isNaN(new Date(dateStr).getTime())) {
          return t('quotes.document.invalidDate', { defaultValue: 'Invalid date' });
        }
        return formatCalendarDate(dateStr, DOCUMENT_DATE_OPTIONS);
      } catch {
        return t('quotes.document.invalidDate', { defaultValue: 'Invalid date' });
      }
    },
    [formatCalendarDate, t],
  );

  // quote_date / valid_until are calendar dates stored as UTC midnight. Reduce to the
  // YYYY-MM-DD calendar day so useFormatters formats them as a date-only value
  // (UTC) instead of shifting them through the viewer's timezone. Timestamps stay as-is.
  const formatDateOnly = useCallback(
    (date: string | { toString(): string } | undefined | null) => {
      if (!date) return formatDate(date);
      const str = date instanceof Date ? date.toISOString() : typeof date === 'string' ? date : date.toString();
      const match = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(?:Z|\+00:00)?$/.exec(str);
      return formatDate(match ? match[1] : str);
    },
    [formatDate],
  );

  const hasOptionalItems = items.some((item) => item.is_optional);
  const canEditSelections = selection?.canEdit ?? false;
  const onToggle = selection?.onToggle;

  const renderItemsTable = (rowItems: QuoteDocumentItem[]) => (
    <div className="overflow-x-auto rounded-md border">
      <table className="min-w-full divide-y text-sm">
        <thead className="bg-muted/50">
          <tr>
            <th className="px-cell-x py-list-row text-left font-medium text-muted-foreground">{t('quotes.detail.columns.description', { defaultValue: 'Description' })}</th>
            <th className="px-cell-x py-list-row text-left font-medium text-muted-foreground">{t('quotes.detail.columns.qty', { defaultValue: 'Qty' })}</th>
            <th className="px-cell-x py-list-row text-left font-medium text-muted-foreground">{t('quotes.detail.columns.rate', { defaultValue: 'Rate' })}</th>
            <th className="px-cell-x py-list-row text-left font-medium text-muted-foreground">{t('quotes.detail.columns.amount', { defaultValue: 'Amount' })}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rowItems.map((item) => {
            const isIncluded = isQuoteItemIncluded(item);
            const image = images[item.publicRef ?? item.quote_item_id ?? ''];
            return (
              <tr key={item.publicRef ?? item.quote_item_id} className={!isIncluded ? 'opacity-60' : undefined}>
                <td className="px-cell-x py-list-row">
                  <div className="flex flex-col gap-fact">
                    {image ? (
                      <div className="flex items-center gap-block">
                        <img
                          src={image}
                          alt={item.description}
                          className="h-16 w-16 shrink-0 rounded border bg-white object-contain"
                        />
                        <span>{item.description}</span>
                      </div>
                    ) : (
                      <span>{item.description}</span>
                    )}
                    {item.is_optional && (
                      <div className="flex flex-wrap items-center gap-toolbar text-xs text-muted-foreground">
                        <Badge variant="outline" className="text-[10px]">{t('quotes.detail.optional', { defaultValue: 'Optional' })}</Badge>
                        <span>
                          {isIncluded
                            ? t('quotes.detail.included', { defaultValue: 'Included' })
                            : t('quotes.detail.excluded', { defaultValue: 'Excluded' })}
                        </span>
                      </div>
                    )}
                    {item.is_optional && onToggle && (
                      <div className="pt-fact">
                        <Switch
                          id={`quote-item-${item.publicRef ?? item.quote_item_id}-selection`}
                          checked={isIncluded}
                          disabled={!canEditSelections || selection?.disabled}
                          onCheckedChange={(checked) => onToggle(item.quote_item_id ?? item.publicRef!, checked)}
                          className="data-[state=checked]:bg-primary-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 ring-offset-background"
                          label={isIncluded
                            ? t('quotes.detail.include', { defaultValue: 'Include' })
                            : t('quotes.detail.exclude', { defaultValue: 'Exclude' })}
                          size="sm"
                        />
                      </div>
                    )}
                  </div>
                </td>
                <td className="px-cell-x py-list-row text-muted-foreground">{item.quantity}</td>
                <td className="px-cell-x py-list-row text-muted-foreground">
                  {formatCurrency(item.unit_price || 0, quote.currency_code)}
                </td>
                <td className="px-cell-x py-list-row">
                  {formatCurrency(
                    preview && item.is_discount
                      ? preview.discountAmountById.get(item.quote_item_id ?? '') ?? 0
                      : item.total_price || 0,
                    quote.currency_code,
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const renderLineItems = () => {
    if (distinctLocationCount(items) >= 2) {
      const groups = groupQuoteItemsByLocation(items, locations);
      return (
        <div className="space-y-block">
          {groups.map((group) => {
            // Per-group subtotal honours the local optional-item selection,
            // via the shared totals function when the preview is available.
            const subtotal = preview
              ? preview.perGroup.get(group.key)?.subtotal ?? 0
              : group.items
                  .filter((i) => !i.is_discount && isQuoteItemIncluded(i))
                  .reduce((sum, i) => sum + (Number(i.total_price) || 0), 0);
            const addressLines = formatClientPortalLocationLines(group.location);
            return (
              <div key={group.key} className="overflow-hidden rounded-md border">
                <div className="flex flex-col gap-toolbar border-b bg-muted/40 px-tile-x py-tile-y md:flex-row md:items-start md:justify-between">
                  <div>
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t('quotes.locations.groupHeading', { defaultValue: 'Location' })}
                    </div>
                    {group.location?.location_name ? (
                      <div className="mt-label font-medium">{group.location.location_name}</div>
                    ) : null}
                    {addressLines.length > 0 ? (
                      <div className="text-xs text-muted-foreground whitespace-pre-line">
                        {addressLines.join('\n')}
                      </div>
                    ) : !group.location ? (
                      <div className="text-xs text-muted-foreground">
                        {t('quotes.locations.unassigned', { defaultValue: 'Items without a location' })}
                      </div>
                    ) : null}
                  </div>
                  <div className="text-sm md:text-right">
                    <div className="text-xs uppercase tracking-wide text-muted-foreground">
                      {t('quotes.locations.subtotal', { defaultValue: 'Location subtotal' })}
                    </div>
                    <div className="mt-label font-semibold">
                      {formatCurrency(subtotal, quote.currency_code)}
                    </div>
                  </div>
                </div>
                {renderItemsTable(group.items)}
              </div>
            );
          })}
        </div>
      );
    }

    return renderItemsTable(items);
  };

  const number = quote.quote_number ||
    (quote.quote_id
      ? t('quotes.detail.fallbackTitle', { defaultValue: 'Quote {{id}}', id: quote.quote_id.slice(0, 8) })
      : t('quotes.detail.unnumberedTitle', { defaultValue: 'Quote' }));
  const status = (
    <Badge variant={STATUS_VARIANTS[(quote.status || 'draft') as QuoteStatus] || 'secondary'}>
      {formatQuoteStatus((quote.status || 'draft') as QuoteStatus)}
    </Badge>
  );
  const body = (
      <div className="space-y-block p-card">
        {topSlot}

        <div className="grid gap-block sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">{t('quotes.detail.quoteDate', { defaultValue: 'Quote date' })}</p>
            <p className="mt-label text-sm">{formatDateOnly(quote.quote_date)}</p>
          </div>
          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">{t('quotes.detail.validUntil', { defaultValue: 'Valid until' })}</p>
            <p className="mt-label text-sm">{formatDateOnly(quote.valid_until)}</p>
          </div>
          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">{t('quotes.detail.poNumber', { defaultValue: 'PO number' })}</p>
            <p className="mt-label text-sm">{quote.po_number || '—'}</p>
          </div>
          <div>
            <p className="text-xs font-medium uppercase text-muted-foreground">{t('quotes.detail.total', { defaultValue: 'Total' })}</p>
            <p className="mt-label text-lg font-semibold">
              {formatCurrency(totals.totalAmount, quote.currency_code)}
            </p>
          </div>
        </div>

        {quote.description && (
          <div>
            <h3 className="mb-title text-sm font-semibold">{t('quotes.detail.scopeOfWork', { defaultValue: 'Scope of work' })}</h3>
            <p className="text-sm text-muted-foreground whitespace-pre-wrap">{quote.description}</p>
          </div>
        )}

        {quote.client_notes && (
          <div>
            <h3 className="mb-title text-sm font-semibold">{t('quotes.detail.notes', { defaultValue: 'Notes' })}</h3>
            <p className="text-sm text-muted-foreground whitespace-pre-wrap">{quote.client_notes}</p>
          </div>
        )}

        {/* Line Items */}
        <div>
          <h3 className="mb-title text-sm font-semibold">{t('quotes.detail.lineItems', { defaultValue: 'Line items' })}</h3>
          {hasOptionalItems && onToggle && (
            <p className="mb-block text-sm text-muted-foreground">
              {canEditSelections
                ? t('quotes.detail.optionalToggleHint', { defaultValue: 'Toggle optional items to preview your preferred quote total before responding.' })
                : t('quotes.detail.optionalLockedHint', { defaultValue: 'Optional item selections are locked once the quote is no longer awaiting your response.' })}
            </p>
          )}
          {selection?.previewUnavailable && (
            <p className="mb-block text-sm text-muted-foreground">
              {t('quotes.detail.previewUnavailable', { defaultValue: 'A live preview is unavailable for this quote, so the totals shown are the current saved totals. Your selections are still sent when you accept.' })}
            </p>
          )}
          {renderLineItems()}
        </div>

        {/* Totals */}
        <div className="grid gap-toolbar md:max-w-sm md:ml-auto">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">{t('quotes.detail.subtotal', { defaultValue: 'Subtotal' })}</span>
            <span>{formatCurrency(totals.subtotal, quote.currency_code)}</span>
          </div>
          {totals.discountTotal !== 0 && (
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{t('quotes.detail.discounts', { defaultValue: 'Discounts' })}</span>
              <span>-{formatCurrency(Math.abs(totals.discountTotal), quote.currency_code)}</span>
            </div>
          )}
          {totals.tax !== 0 && (
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{t('quotes.detail.tax', { defaultValue: 'Tax' })}</span>
              <span>{formatCurrency(totals.tax, quote.currency_code)}</span>
            </div>
          )}
          <div className="flex items-center justify-between border-t pt-line text-sm font-semibold">
            <span>{t('quotes.detail.total', { defaultValue: 'Total' })}</span>
            <span>{formatCurrency(totals.totalAmount, quote.currency_code)}</span>
          </div>
        </div>

        {footerSlot}

        {hasQuoteTermsContent(quote.terms_and_conditions_block, quote.terms_and_conditions) && (
          <div>
            <h3 className="mb-head text-sm font-semibold">{t('quotes.detail.termsAndConditions', { defaultValue: 'Terms & conditions' })}</h3>
            <QuoteTermsContent
              id={termsId}
              block={quote.terms_and_conditions_block}
              text={quote.terms_and_conditions}
              textClassName="text-sm text-muted-foreground"
              richClassName="text-sm text-muted-foreground"
            />
          </div>
        )}
      </div>
  );

  // A page of the portal has a back control and the heading row of every record; the public
  // document carries its title on the card.
  if (back) {
    return (
      <>
        <RecordHeading back={back} title={number} badges={status} subtitle={quote.title} actions={actions} />
        <Card className="overflow-hidden">{body}</Card>
      </>
    );
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-col gap-toolbar border-b px-card-x py-card-y sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{number}</h1>
          <p className="text-sm text-muted-foreground">{quote.title}</p>
        </div>
        <div className="flex items-center gap-toolbar">
          {actions}
          {pdfHref && (
            <a
              id="quote-document-download-pdf"
              href={pdfHref}
              className="inline-flex items-center text-sm font-medium text-primary-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 ring-offset-background"
            >
              <Download className="mr-toolbar h-4 w-4" />
              {t('quotes.detail.downloadPdf', { defaultValue: 'Download PDF' })}
            </a>
          )}
          {status}
        </div>
      </div>
      {body}
    </Card>
  );
};

export default QuoteDocumentView;
