import { TenantEntity } from './index';
import type { ISO8601String } from '../lib/temporal';
import type { DiscountType, TaxSource } from './invoice.interfaces';
import type { TemplateAst } from '../lib/invoice-template-ast';

export type QuoteStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'sent'
  | 'accepted'
  | 'rejected'
  | 'expired'
  | 'converted'
  | 'cancelled'
  | 'superseded'
  | 'archived';

export const REVISABLE_QUOTE_STATUSES: ReadonlyArray<QuoteStatus> = [
  'sent',
  'rejected',
  'expired',
  'cancelled',
  'accepted',
] as const;

export interface IQuoteItem extends TenantEntity {
  quote_item_id: string;
  quote_id: string;
  service_id?: string | null;
  service_item_kind?: 'service' | 'product' | null;
  service_name?: string | null;
  service_sku?: string | null;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit' | null;
  description: string;
  /** Snapshot of the catalog item's description taken when the line was added
   *  or its catalog selection changed. Null for custom/discount lines, for
   *  catalog rows whose description was empty at capture time, and for rows
   *  created before this column existed. Never refreshed automatically: it
   *  changes only through an explicit write that names this line (a user edit
   *  or "Use current product description"). */
  catalog_description?: string | null;
  /** True when, at the line's last explicit write, `catalog_description`
   *  differed from the product's catalog text. Server-derived; never accepted
   *  from callers. */
  catalog_description_edited?: boolean;
  quantity: number;
  unit_price: number;
  cost?: number | null;
  cost_currency?: string | null;
  total_price: number;
  tax_amount: number;
  net_amount: number;
  unit_of_measure?: string | null;
  unit_code?: string | null;
  display_order: number;
  phase?: string | null;
  is_optional: boolean;
  is_selected: boolean;
  is_recurring: boolean;
  billing_frequency?: string | null;
  is_discount?: boolean;
  discount_type?: DiscountType | null;
  discount_percentage?: number | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  is_taxable?: boolean;
  tax_region?: string | null;
  tax_rate?: number | null;
  /** Read-only, client-portal payload only: tax this row carries when included (server-resolved, minor units). Used for the local optional-item preview; never persisted. */
  tax_amount_if_included?: number | null;
  /** Read-only, client-portal payload only: exact percentage behind `tax_amount_if_included`, so the preview can re-tax the row on its discounted base. Never persisted. */
  tax_rate_if_included?: number | null;
  location_id?: string | null;
  /** Set by recalculation when this taxable row's region had no active rate: its tax is stored as 0, not calculated. */
  tax_unresolved?: boolean;
  /** The document the line's picture came from. Server-written. */
  image_document_id?: string | null;
  /** The stored preview the quote shows; null while that preview is still being made. Server-written. */
  image_file_id?: string | null;
  /** "No image" was chosen on this line. */
  image_hidden?: boolean | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export interface IQuoteActivity extends TenantEntity {
  activity_id: string;
  quote_id: string;
  activity_type: string;
  description: string;
  performed_by?: string | null;
  metadata?: Record<string, unknown>;
  created_at?: ISO8601String;
}

/**
 * Authored BlockNote block array backing rich Terms & Conditions.
 * `quotes.terms_and_conditions` remains the flattened plain-text projection
 * rendered when this is NULL.
 */
export type QuoteTermsBlockContent = Array<Record<string, unknown>>;

/** Display projection of a quote_decisions row. */
export interface IQuoteDecisionSummary {
  decision_id: string;
  decision: 'accepted' | 'rejected';
  method: 'portal' | 'email_link' | 'msp_marked' | 'external';
  signer_name?: string | null;
  signer_email?: string | null;
  signer_title?: string | null;
  comment?: string | null;
  decided_at: ISO8601String;
}

/** The outside quoting tool an imported, already ordered quote came from. MSP-side only. */
export interface IQuoteExternalSource {
  system: string;
  external_quote_id: string;
  external_number: string | null;
  url: string | null;
}

export interface IQuote extends TenantEntity {
  quote_id: string;
  quote_number?: string | null;
  client_id?: string | null;
  contact_id?: string | null;
  title: string;
  description?: string | null;
  quote_date?: ISO8601String | null;
  valid_until?: ISO8601String | null;
  status?: QuoteStatus | null;
  version: number;
  parent_quote_id?: string | null;
  po_number?: string | null;
  recurring_section_title?: string | null;
  onetime_section_title?: string | null;
  subtotal: number;
  discount_total: number;
  tax: number;
  total_amount: number;
  currency_code: string;
  tax_source?: TaxSource | null;
  internal_notes?: string | null;
  client_notes?: string | null;
  terms_and_conditions?: string | null;
  terms_and_conditions_block?: QuoteTermsBlockContent | null;
  is_template: boolean;
  template_id?: string | null;
  converted_contract_id?: string | null;
  converted_invoice_id?: string | null;
  sent_at?: ISO8601String | null;
  viewed_at?: ISO8601String | null;
  accepted_at?: ISO8601String | null;
  accepted_by?: string | null;
  accepted_by_name?: string | null;
  /** Decision audit rows, newest first (from quote_decisions). Populated by getQuote. */
  decisions?: IQuoteDecisionSummary[];
  /** Loaded by the MSP quote detail only; never part of the document, email or client portal. */
  external_source?: IQuoteExternalSource | null;
  rejected_at?: ISO8601String | null;
  rejection_reason?: string | null;
  cancelled_at?: ISO8601String | null;
  expired_at?: ISO8601String | null;
  converted_at?: ISO8601String | null;
  archived_at?: ISO8601String | null;
  opportunity_id?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
  quote_items?: IQuoteItem[];
  quote_activities?: IQuoteActivity[];
  /** Returned by an update that changed the client on a draft quote. Never stored on the quote. */
  tax_area_changes?: IQuoteTaxAreaChanges;
}

/** What a client change did to the tax areas saved on a quote's non-discount lines. */
export interface IQuoteTaxAreaChanges {
  /** The old client's area was replaced; `to` is null when nothing resolves one. */
  changed: Array<{ quote_item_id: string; from: string; to: string | null }>;
  /** Not one of the old client's areas, so left as it was. */
  kept: Array<{ quote_item_id: string; tax_region: string }>;
}

export interface IQuoteWithClient extends IQuote {
  client_name?: string | null;
  contact_name?: string | null;
}

export interface IQuoteListItem extends IQuote {
  client_name?: string | null;
  /** Real uploaded client logo URL (batched); null when none. */
  logoUrl?: string | null;
  display_quote_number: string;
}

export type QuoteConversionTarget = 'contract' | 'invoice' | 'sales_order' | 'excluded';

export interface QuoteConversionPreviewItem {
  quote_item_id: string;
  description: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  is_optional: boolean;
  is_selected: boolean;
  is_recurring: boolean;
  is_discount?: boolean;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit' | null;
  target: QuoteConversionTarget;
  reason?: string | null;
  location_id?: string | null;
  location_name?: string | null;
}

/** A quote discount's recurring share as it lands on one converted contract line. */
export interface QuoteConversionPreviewDiscount {
  quote_item_id: string;
  /** quote_item_id of the recurring row whose contract line the discount reduces. */
  line_quote_item_id: string;
  description: string;
  line_description: string;
  discount_type: 'percentage' | 'fixed';
  /** Percent units (e.g. 10) when `discount_type` is percentage, else null. */
  percentage: number | null;
  /** Reduction per billing period of the line, minor units (positive). */
  amount: number;
  billing_frequency: string | null;
}

export interface QuoteConversionPreview {
  quote_id: string;
  available_actions: Array<'contract' | 'invoice' | 'both' | 'sales_order'>;
  /** An existing sales order must be reconciled before creating the remaining invoice. */
  invoice_error?: string | null;
  /** Set when a recurring item cannot become a billable contract line; contract conversion is unavailable. */
  contract_blocked_reason?: string | null;
  /** Description of the service-less recurring item behind `contract_blocked_reason`, for localized display. */
  contract_blocked_item_description?: string | null;
  contract_items: QuoteConversionPreviewItem[];
  /** Recurring discount shares a contract conversion writes as line discounts. */
  contract_discounts: QuoteConversionPreviewDiscount[];
  /** Recurring charge per month (cadences normalized) before carried discounts, minor units. */
  contract_monthly_before_discounts: number;
  /** Recurring charge per month after carried discounts, minor units. */
  contract_monthly_total: number;
  /** One-time items an invoice conversion would bill right now — mirrors the
   *  runtime exclusion of product lines already claimed by a sales order. */
  invoice_items: QuoteConversionPreviewItem[];
  /** With no sales order yet: the product lines a new sales order would take
   *  (these still invoice directly if invoice conversion runs first). With an
   *  existing sales order: the lines it claimed, billed on fulfillment. */
  sales_order_items: QuoteConversionPreviewItem[];
  excluded_items: QuoteConversionPreviewItem[];
  /** The sales order already converted from this quote, when one exists. */
  existing_sales_order: { so_id: string; so_number: string | null } | null;
}

export interface QuoteViewModelParty {
  name: string;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  logo_url?: string | null;
}

export interface QuoteViewModelLocation {
  id: string;
  location_name?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  address_line3?: string | null;
  city?: string | null;
  state_province?: string | null;
  postal_code?: string | null;
  country_code?: string | null;
  country_name?: string | null;
  region_code?: string | null;
  /** Pre-joined full address, handy for single-line template fields. */
  full_address?: string | null;
}

export interface QuoteViewModelLineItem {
  quote_item_id: string;
  service_id?: string | null;
  service_item_kind?: 'service' | 'product' | null;
  service_name?: string | null;
  service_sku?: string | null;
  billing_method?: 'fixed' | 'hourly' | 'usage' | 'per_unit' | null;
  description: string;
  /** Quote-time snapshot of the catalog description; null when none was
   *  captured (custom/discount lines, legacy rows, empty catalog text). */
  catalog_description?: string | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  tax_amount: number;
  net_amount: number;
  unit_of_measure?: string | null;
  unit_code?: string | null;
  phase?: string | null;
  is_optional: boolean;
  is_selected: boolean;
  /**
   * Row marker for optional lines — "Optional (included)" for a selected
   * add-on that counts toward the total, "Optional (if selected)" for a
   * pending one; null for required rows. Localized by the PDF service.
   */
  optional_label?: string | null;
  is_recurring: boolean;
  billing_frequency?: string | null;
  is_discount?: boolean;
  discount_type?: DiscountType | null;
  discount_percentage?: number | null;
  applies_to_item_id?: string | null;
  applies_to_service_id?: string | null;
  tax_region?: string | null;
  tax_rate?: number | null;
  location_id?: string | null;
  /** Resolved location object, when available. */
  location?: QuoteViewModelLocation | null;
  /** The line's picture as embedded data. Loaded only for a layout that shows it. */
  image_url?: string | null;
  /** Alternative text: the line name, never the document name. */
  image_alt?: string | null;
}

export interface QuoteViewModelPhase {
  name: string;
  items: QuoteViewModelLineItem[];
}

export interface QuoteViewModelLocationGroup {
  location_id: string | null;
  location?: QuoteViewModelLocation | null;
  /** Convenience fields duplicated for simpler template binding expressions. */
  name?: string | null;
  address?: string | null;
  items: QuoteViewModelLineItem[];
  subtotal: number;
  tax: number;
  total: number;
}

/**
 * One cadence band of a quote (Monthly / Quarterly / Semi-annually / Annually /
 * any other recurring cadence / One-time). `items` are the rows that count
 * toward the total (required rows and selected optional add-ons) with their
 * per-band subtotal/tax/total; `optional_items` and `optional_*` carry the
 * pending "if selected" add-ons that are excluded from every total.
 */
export interface QuoteViewModelCadenceGroup {
  cadence_key: string;
  /** Localized band label; English fallback is emitted by the adapter. */
  name?: string | null;
  /**
   * Set when `name` came from the quote's own `recurring_section_title` /
   * `onetime_section_title` instead of the cadence vocabulary, so the document
   * label localization leaves the author's wording alone.
   */
  name_is_custom?: boolean;
  /**
   * Localized "{{cadence}} Total" band-footer label (e.g. "Monthly Total").
   * English fallback (`${name} Total`) is emitted by the adapter and replaced
   * with the localized template by the PDF service.
   */
  total_label?: string | null;
  is_recurring: boolean;
  items: QuoteViewModelLineItem[];
  subtotal: number;
  tax: number;
  total: number;
  optional_items: QuoteViewModelLineItem[];
  optional_subtotal: number;
  optional_tax: number;
  optional_total: number;
}

export interface QuoteViewModel {
  quote_id: string;
  quote_number: string;
  title: string;
  description?: string | null;
  scope_of_work?: string | null;
  quote_date?: ISO8601String | null;
  valid_until?: ISO8601String | null;
  status?: QuoteStatus | null;
  version: number;
  po_number?: string | null;
  recurring_section_title?: string | null;
  onetime_section_title?: string | null;
  currency_code: string;
  subtotal: number;
  discount_total: number;
  tax: number;
  total_amount: number;
  terms_and_conditions?: string | null;
  terms_and_conditions_block?: QuoteTermsBlockContent | null;
  /** Structured block when authored, otherwise the plain-text projection. */
  terms_and_conditions_rich?: string | QuoteTermsBlockContent | null;
  client_notes?: string | null;
  client_id?: string | null;
  contact_id?: string | null;
  client?: QuoteViewModelParty | null;
  contact?: QuoteViewModelParty | null;
  tenant?: QuoteViewModelParty | null;
  line_items: QuoteViewModelLineItem[];
  recurring_items?: QuoteViewModelLineItem[];
  onetime_items?: QuoteViewModelLineItem[];
  service_items?: QuoteViewModelLineItem[];
  product_items?: QuoteViewModelLineItem[];
  recurring_subtotal?: number;
  recurring_tax?: number;
  recurring_total?: number;
  onetime_subtotal?: number;
  onetime_tax?: number;
  onetime_total?: number;
  service_subtotal?: number;
  service_tax?: number;
  service_total?: number;
  product_subtotal?: number;
  product_tax?: number;
  product_total?: number;
  phases?: QuoteViewModelPhase[];
  /**
   * Pre-computed location groupings for templates that want per-location
   * bands. When items span only one location (or none), this may be empty.
   */
  groups_by_location?: QuoteViewModelLocationGroup[];
  /**
   * Pre-computed cadence bands for templates that want per-cadence sections.
   * Only non-empty bands are emitted, in canonical cadence order (monthly →
   * quarterly → semi-annually → annually → other → one-time). Band
   * `subtotal/tax/total` are required-only; `optional_*` carry the add-ons.
   */
  groups_by_cadence?: QuoteViewModelCadenceGroup[];
  /**
   * The subset of `groups_by_cadence` that actually carries optional items.
   * Templates render the "Optional (if selected)" sections from this so empty
   * optional sections are omitted without a node-level conditional.
   */
  groups_by_cadence_with_optionals?: QuoteViewModelCadenceGroup[];
  /** Optional (if-selected) add-on totals, excluded from `subtotal`/`total_amount`. */
  optional_subtotal?: number;
  optional_tax?: number;
  optional_total?: number;
  /**
   * True when items span ≥2 distinct locations — a convenience flag for
   * templates that auto-branch between flat and grouped layouts.
   */
  has_multiple_locations?: boolean;
  accepted_by_name?: string | null;
  accepted_at?: ISO8601String | null;
  /**
   * Who accepted the quote and how. Populated only when the renderer is handed
   * acceptance details (the signed copy of a quote accepted through an emailed
   * link); null/absent for every other render, so a sent quote is unchanged.
   */
  acceptance?: QuoteViewModelAcceptance | null;
}

/** The acceptance record shown on a signed quote copy. */
export interface QuoteViewModelAcceptance {
  signer_name: string;
  signer_email?: string | null;
  signer_title?: string | null;
  accepted_at: ISO8601String;
  method: string;
  ip_address?: string | null;
}

export type QuoteDocumentTemplateSource = 'standard' | 'custom';

export interface IQuoteDocumentTemplate extends TenantEntity {
  template_id: string;
  name: string;
  version: number;
  templateAst?: TemplateAst | null;
  isStandard?: boolean;
  is_default?: boolean;
  isTenantDefault?: boolean;
  templateSource?: QuoteDocumentTemplateSource;
  standard_quote_document_template_code?: string;
  selectValue?: string;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export const QUOTE_STATUS_VALUES: ReadonlyArray<QuoteStatus> = [
  'draft',
  'pending_approval',
  'approved',
  'sent',
  'accepted',
  'rejected',
  'expired',
  'converted',
  'cancelled',
  'superseded',
  'archived',
] as const;

export const QUOTE_STATUS_LABEL_DEFAULTS: Record<QuoteStatus, string> = {
  draft: 'Draft',
  pending_approval: 'Pending Approval',
  approved: 'Approved',
  sent: 'Sent',
  accepted: 'Accepted',
  rejected: 'Rejected',
  expired: 'Expired',
  converted: 'Converted',
  cancelled: 'Cancelled',
  superseded: 'Superseded',
  archived: 'Archived',
};

export const QUOTE_STATUS_DESCRIPTION_DEFAULTS: Record<QuoteStatus, string> = {
  draft: 'Quote is being prepared',
  pending_approval: 'Quote is waiting for internal approval',
  approved: 'Quote is approved and ready to send',
  sent: 'Quote has been sent to the client',
  accepted: 'Client accepted the quote',
  rejected: 'Client rejected the quote',
  expired: 'Quote passed its validity date',
  converted: 'Quote has been converted to billing records',
  cancelled: 'Quote was cancelled before conversion',
  superseded: 'Quote was replaced by a revision',
  archived: 'Quote is archived and read-only',
};

/**
 * @deprecated Use the `useQuoteStatusOptions`, `useFormatQuoteStatus`, or
 * `useFormatQuoteStatusDescription` hooks from `@alga-psa/billing/hooks/useQuoteEnumOptions`
 * for UI rendering. This map stays in place as an English-only fallback for
 * non-UI callers (logging, tests); do not add new consumers.
 */
export const QUOTE_STATUS_METADATA: Record<QuoteStatus, { label: string; description: string }> =
  QUOTE_STATUS_VALUES.reduce((acc, value) => {
    acc[value] = {
      label: QUOTE_STATUS_LABEL_DEFAULTS[value],
      description: QUOTE_STATUS_DESCRIPTION_DEFAULTS[value],
    };
    return acc;
  }, {} as Record<QuoteStatus, { label: string; description: string }>);
