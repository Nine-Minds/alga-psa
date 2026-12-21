/**
 * Community Edition inert stubs for customer-safe invoice licence breakdown
 * presentation & PDF appendix rendering (plan pl-1c2265e9, slice S18, feature F036).
 *
 * Imports nothing from `ee/` or `@alga-psa/billing`.
 */
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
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

export function formatLicenceBreakdownCalendarDatePure(
  _value: string | null | undefined,
  _dateFormat?: CountryDateFormat
): string {
  return '';
}

export function formatLicenceBreakdownQuantityPure(_quantity: string | number): string {
  return '0';
}

export function formatLicenceBreakdownProrationLabelPure(
  _segment: Pick<
    MarketplaceClientSafeInvoiceEvidenceSegment,
    'isProrated' | 'coveredDays' | 'periodDays'
  >,
  _t?: InvoiceLicenceBreakdownLabelTranslator
): string | null {
  return null;
}

export function buildInvoiceLicenceBreakdownTemplateRowsPure(
  _snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot | null | undefined,
  _options?: InvoiceLicenceBreakdownRenderOptions
): InvoiceLicenceBreakdownTemplateRow[] {
  return [];
}

export function renderInvoiceLicenceBreakdownAppendixHtml(
  _snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot | null | undefined,
  _options?: InvoiceLicenceBreakdownRenderOptions
): string | null {
  return null;
}

export function appendLicenceBreakdownAppendixToHtmlDocument(
  htmlDocument: string,
  _appendixHtml: string | null | undefined
): string {
  return htmlDocument;
}
