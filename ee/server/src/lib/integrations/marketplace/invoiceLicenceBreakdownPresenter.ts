/**
 * Customer-safe licence breakdown presentation & print-ready PDF appendix
 * renderer driven strictly by saved S12 invoice evidence snapshots
 * (plan pl-1c2265e9, slice S18, feature F036).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 * Strict allowlist invariant: reads ONLY `CLIENT_SAFE_SNAPSHOT_HEADER_KEYS`
 * and `CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS`. Never emits wholesale cost, margin,
 * supplier offers, pricing policies, version tokens, internal UUIDs, or pool
 * residuals.
 */
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import {
  SYSTEM_DATE_FORMAT,
  type CountryDateFormat,
  type DateFieldPart,
} from '@alga-psa/core/i18n/countryDateFormat';
import type {
  MarketplaceClientSafeInvoiceEvidenceSegment,
  MarketplaceClientSafeInvoiceEvidenceSnapshot,
  MarketplaceInvoiceEvidenceSegmentKind,
} from './invoiceEvidenceSnapshotContracts';

export type InvoiceLicenceBreakdownLabelTranslator = (
  key: string,
  options: { defaultValue: string; [key: string]: unknown }
) => string;

export interface InvoiceLicenceBreakdownRenderOptions {
  readonly locale?: string;
  readonly dateFormat?: CountryDateFormat;
  readonly t?: InvoiceLicenceBreakdownLabelTranslator;
}

/**
 * Customer-safe row shape exposed to invoice template AST collections
 * (`licenseBreakdown`) and mirrored in `WasmInvoiceLicenseBreakdownSegment`.
 */
export interface InvoiceLicenceBreakdownTemplateRow {
  readonly productName: string;
  readonly productSku: string | null;
  readonly unitOfMeasure: string;
  readonly lineDescription: string;
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly dateRangeLabel: string;
  readonly quantity: string;
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly prorationLabel: string | null;
  readonly segmentKind: MarketplaceInvoiceEvidenceSegmentKind;
  readonly sellUnitRateMinorUnits: number;
  readonly sellNetAmountMinorUnits: number;
  readonly currencyCode: string;
}

const FALLBACK_LOCALE = 'en-US';
const TWO_DIGIT_PARTS: ReadonlySet<DateFieldPart> = new Set<DateFieldPart>(['day', 'month']);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function translate(
  t: InvoiceLicenceBreakdownLabelTranslator | undefined,
  key: string,
  defaultValue: string,
  params?: Record<string, unknown>
): string {
  if (!t) {
    return defaultValue;
  }
  return String(t(key, { ...params, defaultValue }));
}

function extractCalendarDateParts(value: string): { year: string; month: string; day: string } | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;

  const prefixMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (prefixMatch) {
    const [, year, month, day] = prefixMatch;
    const utcCheck = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (
      utcCheck.getUTCFullYear() === Number(year) &&
      utcCheck.getUTCMonth() === Number(month) - 1 &&
      utcCheck.getUTCDate() === Number(day)
    ) {
      return { year, month, day };
    }
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return {
    year: String(parsed.getUTCFullYear()).padStart(4, '0'),
    month: String(parsed.getUTCMonth() + 1).padStart(2, '0'),
    day: String(parsed.getUTCDate()).padStart(2, '0'),
  };
}

/**
 * Format a calendar date (`YYYY-MM-DD` or ISO string) strictly in UTC using
 * the recipient country's date shape so dates never shift across timezones.
 */
export function formatLicenceBreakdownCalendarDatePure(
  value: string | null | undefined,
  dateFormat: CountryDateFormat = SYSTEM_DATE_FORMAT
): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return '';
  const parts = extractCalendarDateParts(trimmed);
  if (!parts) return trimmed;

  const byPart: Record<DateFieldPart, string> = {
    year: parts.year,
    month: parts.month,
    day: parts.day,
  };
  return dateFormat.order
    .map((part) => {
      const raw = byPart[part];
      return TWO_DIGIT_PARTS.has(part) ? raw.padStart(2, '0') : raw;
    })
    .join(dateFormat.separator);
}

/**
 * Format a numeric(20, 6) quantity string for customer display, stripping
 * redundant trailing decimal zeros while preserving non-zero fractional digits.
 */
export function formatLicenceBreakdownQuantityPure(quantity: string | number): string {
  const trimmed = String(quantity ?? '').trim();
  if (!trimmed) return '0';
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  if (!trimmed.includes('.')) {
    return trimmed === '-0' ? '0' : trimmed;
  }
  const normalized = trimmed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return normalized === '-0' ? '0' : normalized;
}

export function formatLicenceBreakdownProrationLabelPure(
  segment: Pick<
    MarketplaceClientSafeInvoiceEvidenceSegment,
    'isProrated' | 'coveredDays' | 'periodDays'
  >,
  t?: InvoiceLicenceBreakdownLabelTranslator
): string | null {
  if (!segment.isProrated) {
    return null;
  }
  if (segment.coveredDays != null && segment.periodDays != null) {
    const defaultValue = `Prorated · ${segment.coveredDays}/${segment.periodDays} days`;
    return translate(t, 'labels.licenceBreakdown.proratedDays', defaultValue, {
      coveredDays: segment.coveredDays,
      periodDays: segment.periodDays,
    });
  }
  return translate(t, 'labels.licenceBreakdown.prorated', 'Prorated');
}

function formatDateRange(
  start: string | null | undefined,
  end: string | null | undefined,
  dateFormat: CountryDateFormat
): string {
  const formattedStart = formatLicenceBreakdownCalendarDatePure(start, dateFormat);
  const formattedEnd = formatLicenceBreakdownCalendarDatePure(end, dateFormat);
  if (formattedStart && formattedEnd) {
    return `${formattedStart} – ${formattedEnd}`;
  }
  return formattedStart || formattedEnd;
}

function formatSellMoney(minorUnits: number, locale: string, currencyCode: string): string {
  const normalizedCurrency = String(currencyCode || '').trim().toUpperCase();
  const safeAmount = Number.isFinite(minorUnits) ? Math.round(minorUnits) : 0;
  try {
    return formatCurrencyFromMinorUnits(safeAmount, locale || FALLBACK_LOCALE, normalizedCurrency);
  } catch {
    return `${normalizedCurrency} ${(safeAmount / 100).toFixed(2)}`.trim();
  }
}

/**
 * Pure mapper from the S12 client-safe snapshot to the customer-safe template
 * collection (`WasmInvoiceViewModel.licenseBreakdown`).
 *
 * Explicitly constructs brand-new objects from allowlist properties only.
 */
export function buildInvoiceLicenceBreakdownTemplateRowsPure(
  snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot | null | undefined,
  options: InvoiceLicenceBreakdownRenderOptions = {}
): InvoiceLicenceBreakdownTemplateRow[] {
  if (!snapshot || !Array.isArray(snapshot.segments) || snapshot.segments.length === 0) {
    return [];
  }

  const dateFormat = options.dateFormat ?? SYSTEM_DATE_FORMAT;
  const fallbackCurrency = String(snapshot.currencyCode ?? '').trim().toUpperCase();

  return snapshot.segments.map((seg) => {
    const segmentStart = String(seg.segmentStart ?? '');
    const segmentEnd = String(seg.segmentEnd ?? '');
    const currencyCode = String(seg.currencyCode || fallbackCurrency).trim().toUpperCase();
    const isProrated = Boolean(seg.isProrated);
    const coveredDays = seg.coveredDays != null && Number.isFinite(Number(seg.coveredDays))
      ? Math.trunc(Number(seg.coveredDays))
      : null;
    const periodDays = seg.periodDays != null && Number.isFinite(Number(seg.periodDays))
      ? Math.trunc(Number(seg.periodDays))
      : null;

    return {
      productName: String(seg.productName ?? ''),
      productSku: seg.productSku != null && String(seg.productSku).trim().length > 0
        ? String(seg.productSku)
        : null,
      unitOfMeasure: String(seg.unitOfMeasure ?? ''),
      lineDescription: String(seg.lineDescription ?? ''),
      segmentStart,
      segmentEnd,
      dateRangeLabel: formatDateRange(segmentStart, segmentEnd, dateFormat),
      quantity: formatLicenceBreakdownQuantityPure(seg.quantity),
      isProrated,
      coveredDays,
      periodDays,
      prorationLabel: formatLicenceBreakdownProrationLabelPure(
        { isProrated, coveredDays, periodDays },
        options.t
      ),
      segmentKind: seg.segmentKind === 'contract_change' ? 'contract_change' : 'recurring',
      sellUnitRateMinorUnits: Math.round(Number(seg.sellUnitRateMinorUnits ?? 0)),
      sellNetAmountMinorUnits: Math.round(Number(seg.sellNetAmountMinorUnits ?? 0)),
      currencyCode,
    };
  });
}

/**
 * Render a localized, HTML-escaped, print-ready customer-safe Licence Breakdown
 * appendix from the saved S12 snapshot.
 *
 * Returns `null` when the snapshot is absent or has zero segments.
 */
export function renderInvoiceLicenceBreakdownAppendixHtml(
  snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot | null | undefined,
  options: InvoiceLicenceBreakdownRenderOptions = {}
): string | null {
  const rows = buildInvoiceLicenceBreakdownTemplateRowsPure(snapshot, options);
  if (!snapshot || rows.length === 0) {
    return null;
  }

  const locale = options.locale || FALLBACK_LOCALE;
  const dateFormat = options.dateFormat ?? SYSTEM_DATE_FORMAT;
  const t = options.t;

  const title = translate(t, 'labels.licenceBreakdown.title', 'Licence Breakdown');
  const productHeader = translate(t, 'labels.licenceBreakdown.product', 'Product');
  const serviceDatesHeader = translate(t, 'labels.licenceBreakdown.serviceDates', 'Service Dates');
  const quantityHeader = translate(t, 'labels.licenceBreakdown.quantity', 'Quantity');
  const unitPriceHeader = translate(t, 'labels.licenceBreakdown.unitPrice', 'Unit Price');
  const amountHeader = translate(t, 'labels.licenceBreakdown.amount', 'Amount');
  const adjustmentLabel = translate(t, 'labels.licenceBreakdown.adjustment', 'Mid-period adjustment');
  const billingPeriodLabel = translate(t, 'labels.licenceBreakdown.billingPeriod', 'Billing Period');
  const subtotalLabel = translate(t, 'labels.licenceBreakdown.subtotal', 'Licence Breakdown Subtotal');

  const billingPeriodRange = formatDateRange(
    snapshot.billingPeriodStart,
    snapshot.billingPeriodEnd,
    dateFormat
  );

  // Preserve currency separation: sum sell totals per distinct ISO currency.
  const subtotalsByCurrency = new Map<string, number>();
  for (const row of rows) {
    const currency = row.currencyCode || String(snapshot.currencyCode || '').trim().toUpperCase();
    subtotalsByCurrency.set(
      currency,
      (subtotalsByCurrency.get(currency) ?? 0) + row.sellNetAmountMinorUnits
    );
  }
  const currencyEntries = Array.from(subtotalsByCurrency.entries());
  const multiCurrency = currencyEntries.length > 1;

  const bodyRowsHtml = rows
    .map((row) => {
      const normalizedName = row.productName.trim().toLowerCase();
      const normalizedDesc = row.lineDescription.trim().toLowerCase();
      const showDistinctDescription =
        row.lineDescription.trim().length > 0 && normalizedDesc !== normalizedName;

      const productParts: string[] = [
        `<div style="font-weight:600;color:#111827;">${escapeHtml(row.productName)}${
          row.productSku
            ? ` <span style="font-weight:400;color:#6b7280;font-size:11px;">(${escapeHtml(row.productSku)})</span>`
            : ''
        }</div>`,
      ];
      if (showDistinctDescription) {
        productParts.push(
          `<div style="margin-top:2px;color:#4b5563;font-size:11px;">${escapeHtml(row.lineDescription)}</div>`
        );
      }
      if (row.segmentKind === 'contract_change') {
        productParts.push(
          `<div style="margin-top:2px;color:#4b5563;font-size:10px;text-transform:uppercase;letter-spacing:0.03em;">${escapeHtml(adjustmentLabel)}</div>`
        );
      }

      const quantityDisplay = row.unitOfMeasure
        ? `${row.quantity} ${row.unitOfMeasure}`
        : row.quantity;
      const quantityCellHtml = [
        `<div>${escapeHtml(quantityDisplay)}</div>`,
        row.prorationLabel
          ? `<div style="margin-top:2px;color:#4b5563;font-size:11px;">${escapeHtml(row.prorationLabel)}</div>`
          : '',
      ].join('');

      const unitPriceFormatted = formatSellMoney(row.sellUnitRateMinorUnits, locale, row.currencyCode);
      const amountFormatted = formatSellMoney(row.sellNetAmountMinorUnits, locale, row.currencyCode);

      return [
        '<tr style="border-top:1px solid #e5e7eb;break-inside:avoid;page-break-inside:avoid;">',
        `<td style="padding:7px 8px 7px 0;vertical-align:top;">${productParts.join('')}</td>`,
        `<td style="padding:7px 8px;vertical-align:top;white-space:nowrap;color:#374151;">${escapeHtml(row.dateRangeLabel)}</td>`,
        `<td style="padding:7px 8px;vertical-align:top;color:#374151;">${quantityCellHtml}</td>`,
        `<td style="padding:7px 8px;vertical-align:top;text-align:right;white-space:nowrap;color:#111827;">${escapeHtml(unitPriceFormatted)}</td>`,
        `<td style="padding:7px 0 7px 8px;vertical-align:top;text-align:right;white-space:nowrap;font-weight:600;color:#111827;">${escapeHtml(amountFormatted)}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');

  const subtotalRowsHtml = currencyEntries
    .map(([currency, totalMinorUnits]) => {
      const rowLabel = multiCurrency ? `${subtotalLabel} (${currency})` : subtotalLabel;
      const formattedSubtotal = formatSellMoney(totalMinorUnits, locale, currency);
      return [
        '<tr style="border-top:1px solid #d1d5db;break-inside:avoid;page-break-inside:avoid;">',
        `<td colspan="4" style="padding:8px 8px 2px 0;text-align:right;font-weight:600;color:#374151;">${escapeHtml(rowLabel)}</td>`,
        `<td style="padding:8px 0 2px 8px;text-align:right;white-space:nowrap;font-weight:700;color:#111827;">${escapeHtml(formattedSubtotal)}</td>`,
        '</tr>',
      ].join('');
    })
    .join('');

  const headerPeriodHtml = billingPeriodRange
    ? `<p style="margin:0 0 10px;font-size:11px;color:#4b5563;">${escapeHtml(billingPeriodLabel)}: ${escapeHtml(billingPeriodRange)}</p>`
    : '';

  return [
    '<section data-invoice-licence-breakdown-appendix="true" style="margin:24px 0 0;padding:14px 16px;border:1px solid #d1d5db;border-radius:6px;font-family:inherit;font-size:12px;line-height:1.4;color:#111827;">',
    `<h2 style="margin:0 0 6px;font-size:14px;font-weight:700;color:#111827;break-after:avoid;page-break-after:avoid;">${escapeHtml(title)}</h2>`,
    headerPeriodHtml,
    '<table style="width:100%;border-collapse:collapse;">',
    '<thead style="display:table-header-group;">',
    '<tr style="border-bottom:1px solid #d1d5db;">',
    `<th style="padding:5px 8px 6px 0;text-align:left;font-size:11px;font-weight:600;color:#4b5563;">${escapeHtml(productHeader)}</th>`,
    `<th style="padding:5px 8px 6px;text-align:left;font-size:11px;font-weight:600;color:#4b5563;white-space:nowrap;">${escapeHtml(serviceDatesHeader)}</th>`,
    `<th style="padding:5px 8px 6px;text-align:left;font-size:11px;font-weight:600;color:#4b5563;">${escapeHtml(quantityHeader)}</th>`,
    `<th style="padding:5px 8px 6px;text-align:right;font-size:11px;font-weight:600;color:#4b5563;white-space:nowrap;">${escapeHtml(unitPriceHeader)}</th>`,
    `<th style="padding:5px 0 6px 8px;text-align:right;font-size:11px;font-weight:600;color:#4b5563;white-space:nowrap;">${escapeHtml(amountHeader)}</th>`,
    '</tr>',
    '</thead>',
    `<tbody>${bodyRowsHtml}</tbody>`,
    `<tfoot>${subtotalRowsHtml}</tfoot>`,
    '</table>',
    '</section>',
  ].join('');
}

/**
 * Insert the licence breakdown appendix immediately before `</body>` in a full
 * HTML document, or append to an HTML fragment when no `</body>` tag exists.
 */
export function appendLicenceBreakdownAppendixToHtmlDocument(
  htmlDocument: string,
  appendixHtml: string | null | undefined
): string {
  if (!appendixHtml) {
    return htmlDocument;
  }
  const bodyClose = htmlDocument.lastIndexOf('</body>');
  if (bodyClose === -1) {
    return `${htmlDocument}${appendixHtml}`;
  }
  return `${htmlDocument.slice(0, bodyClose)}${appendixHtml}${htmlDocument.slice(bodyClose)}`;
}
