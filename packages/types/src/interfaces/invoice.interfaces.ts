import type { DateValue, ISO8601String } from '../lib/temporal';
import { TenantEntity } from './index';
import { WasmInvoiceViewModel as RendererInvoiceViewModel, WasmInvoiceViewModel } from '../lib/invoice-renderer/types'; // Import the correct ViewModel
import type { TemplateAst, TemplateChildRows } from '../lib/invoice-template-ast';
import type {
  BillingProfileSource,
  InvoiceTimeEntrySnapshot,
  IRecurringPricingSource,
  IUsageServicePeriodStatus,
} from './billing.interfaces';

// Tax source types for external tax delegation
export type TaxSource = 'internal' | 'external' | 'pending_external';
export type InvoiceRecurringExecutionWindowKind = 'client_cadence_window' | 'contract_cadence_window';
export type InvoiceRecurringCadenceSource = 'client_schedule' | 'contract_anniversary';

// Derived tax import state used for UI + workflow gating (separate from invoice status).
export type TaxImportState = 'not_required' | 'pending' | 'complete';

export function getTaxImportState(taxSource?: TaxSource | null): TaxImportState {
  switch (taxSource) {
    case 'pending_external':
      return 'pending';
    case 'external':
      return 'complete';
    case 'internal':
    default:
      return 'not_required';
  }
}

export interface InvoiceTermSnapshot {
  payment_term_id?: string | null;
  payment_term_name?: string | null;
  payment_term_rule?: { kind: string; days: number } | null;
  payment_term_source?: 'invoice' | 'profile' | 'client' | 'tenant' | 'system' | null;
  due_date_overridden?: boolean | null;
}

export interface IInvoice extends TenantEntity, InvoiceTermSnapshot {
  invoice_id: string;
  client_id: string;
  /** Optional text shown on the credit issuance created by a prepayment invoice. */
  prepayment_description?: string | null;
  /** Snapshot of the purchase order number for this invoice (nullable). */
  po_number?: string | null;
  /**
   * The billing profile's effective payment method when the invoice was
   * generated (`credit_card` | `bank_transfer` | `check`). NULL on invoices
   * generated before it was recorded. Check and bank transfer suppress the
   * online "Pay now" link.
   */
  payment_method?: string | null;
  /** Client contract assignment that generated this invoice (nullable). */
  client_contract_id?: string | null;
  /** Support ticket this manual invoice was raised from (nullable; quick-invoice-a-ticket). */
  ticket_id?: string | null;
  invoice_date: DateValue;
  due_date: DateValue;
  subtotal: number;
  tax: number;
  total_amount: number;
  currency_code: string;
  status: InvoiceStatus;
  invoice_number: string;
  /**
   * Who owns the invoice number: `alga` (default), `pending_external` (provisional,
   * waiting for the accounting system's number) or `external` (number came back).
   */
  invoice_number_source?: 'alga' | 'pending_external' | 'external';
  finalized_at?: DateValue;
  credit_applied: number;
  billing_cycle_id?: string;
  is_manual: boolean;
  /**
   * Monotonic token bumped by every manual adjustment save. The editor sends
   * the revision it loaded; a stale value is rejected instead of overwriting a
   * newer edit.
   */
  draft_adjustment_revision?: number;
  invoice_charges: IInvoiceCharge[];
  /** @deprecated Use invoice_charges instead. */
  invoice_items?: IInvoiceCharge[];
  /** Source of tax calculation: internal (Alga), external (accounting package), pending_external (awaiting import) */
  tax_source?: TaxSource;
  recurring_execution_window_kind?: InvoiceRecurringExecutionWindowKind | null;
  recurring_cadence_source?: InvoiceRecurringCadenceSource | null;
  recurring_service_period_start?: ISO8601String | null;
  recurring_service_period_end?: ISO8601String | null;
  recurring_invoice_window_start?: ISO8601String | null;
  recurring_invoice_window_end?: ISO8601String | null;
}

export interface NetAmountItem {
  quantity: number;
  rate: number;
  is_discount?: boolean;
  discount_type?: DiscountType;
  discount_percentage?: number;
  applies_to_item_id?: string;
  applies_to_service_id?: string; // Reference a service instead of an item
}

/**
 * Identifies the source record a manual invoice line claims, so the line and
 * that record's billed state move together inside the invoice transaction.
 *
 * Used by quick-invoice-a-ticket: a time-entry line marks `time_entries.invoiced`
 * and writes the `invoice_time_entries` link; a ticket-material line marks the
 * `ticket_materials` row billed. The claim is validated and snapshotted from the
 * source rows inside the transaction — callers never supply the work-item
 * snapshot — so a stale, foreign, or ineligible selection fails the whole
 * transaction rather than double-bill or bill a source it does not own.
 */
export type ManualInvoiceSourceLink =
  | { kind: 'time_entry'; entryId: string }
  | { kind: 'ticket_material'; materialId: string; updatedAt: string }
  | { kind: 'ticket_fixed_fee'; entryId: string; updatedAt: string };

export interface IInvoiceChargeRecurringDetailPeriod {
  service_period_start?: ISO8601String | null;
  service_period_end?: ISO8601String | null;
  billing_timing?: 'arrears' | 'advance' | null;
}

/** Snapshot row attached to a rendered invoice charge, keyed by source entry. */
export type IInvoiceChargeTimeEntrySnapshot = InvoiceTimeEntrySnapshot & { entryId: string };

export interface IInvoiceChargeTimeEntryLink {
  itemId: string;
  entryId: string;
  invoiceId: string;
  tenant: string;
  snapshot: unknown;
}

/**
 * Versioned, language-neutral snapshot of a consolidated Fixed bundle, written
 * to `invoice_charges.bundle_presentation` when the invoice is generated.
 * It holds names, raw quantities, pricing basis, order and previous-period
 * quantities - never amounts. Component prices are read from
 * `invoice_charge_fixed_details` when a template that uses them renders.
 */
export const INVOICE_BUNDLE_PRESENTATION_VERSION = 1 as const;

export type InvoiceBundleComparison = 'compared' | 'no_prior_period';

export interface InvoiceBundleComponentSnapshot {
  serviceId: string;
  /** `service_catalog.service_name` at generation. */
  name: string;
  /** Raw configured/revision quantity (not the `|| 1` clamped detail quantity); null when unset. */
  quantity: number | null;
  pricingBasis: 'unit' | 'bundle';
  order: number;
  servicePeriodStart: ISO8601String | null;
  servicePeriodEnd: ISO8601String | null;
  /** Detail rows behind this component; empty for a service removed since the prior period. */
  detailItemIds: string[];
  previousQuantity: number | null;
  comparison: InvoiceBundleComparison;
}

export interface InvoiceBundlePresentation {
  version: typeof INVOICE_BUNDLE_PRESENTATION_VERSION;
  subtitle: string | null;
  /** Invoice-time `invoice_line_description` override; absent in older snapshots. */
  hasDescriptionOverride?: boolean;
  components: InvoiceBundleComponentSnapshot[];
}

/** Opt-in (invoice model option): fixed-detail money for one component detail row. */
export interface IInvoiceBundleComponentAmount {
  allocated_amount: number;
  /** Persisted detail rate; only meaningful for unit-basis services. */
  rate: number;
}

export interface IInvoiceCharge extends TenantEntity, NetAmountItem {
  /** Bundle component snapshot; loaded only with the `includeBundlePresentation` option. */
  bundle_presentation?: InvoiceBundlePresentation | null;
  /** Detail-row money keyed by item_detail_id; loaded only with `includeBundleComponentAmounts`. */
  bundle_component_amounts?: Record<string, IInvoiceBundleComponentAmount>;
  unit_code?: string | null;
  unit_label?: string | null;
  item_id: string;
  invoice_id: string;
  service_id?: string;
  service_period_start?: ISO8601String | null;
  service_period_end?: ISO8601String | null;
  /** Manual adjustment impact window; recurring coverage remains in detail rows. */
  adjustment_period_start?: ISO8601String | null;
  adjustment_period_end?: ISO8601String | null;
  billing_timing?: 'arrears' | 'advance' | null;
  /**
   * Canonical recurring detail periods linked to this charge.
   * When present, these rows are authoritative and the parent service-period
   * fields are summary values derived from them.
   * Historical flat invoices and non-recurring charges omit this field.
   */
  recurring_detail_periods?: IInvoiceChargeRecurringDetailPeriod[];
  /**
   * Immutable billed-time snapshots linked to this charge at generation.
   * Present only on time-backed charges generated after snapshot support;
   * renderer-only metadata — accounting exports must keep ignoring it.
   */
  time_entry_snapshots?: IInvoiceChargeTimeEntrySnapshot[];
  /** All persisted links, including missing/invalid snapshots. Never reconstructed. */
  time_entry_links?: IInvoiceChargeTimeEntryLink[];
  /** Frozen calculator charge type; null on historical charges, with no backfill. */
  billing_charge_type?: string | null;
  service_item_kind?: 'service' | 'product';
  service_sku?: string | null;
  service_name?: string | null;
  contract_line_id?: string; // Added for consolidated fixed items
  description: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  tax_amount: number;
  net_amount: number;
  tax_region?: string;
  tax_rate?: number;
  is_manual: boolean;
  is_taxable?: boolean;
  /** Durable per-line tax intent; null for legacy rows persisted before it existed. */
  tax_treatment?: 'taxable' | 'non_taxable' | null;
  is_discount?: boolean;
  /**
   * True when a manual row's amount was derived from `quantity × unit_price`
   * (an operator credit entered as a negative-rate charge), rather than an
   * authored fixed discount whose amount is quantity-independent. The two
   * shapes share `is_discount`/`discount_type='fixed'`, so the draft edit
   * recalculation uses this flag to pick the right recompute rule.
   */
  is_manual_credit?: boolean;
  discount_type?: DiscountType;
  discount_percentage?: number;
  applies_to_item_id?: string;
  applies_to_service_id?: string; // Reference a service instead of an item
  location_id?: string | null;
  /**
   * Billing profile this charge is attributed to, and which step of the
   * resolution chain produced it. Written for every generated charge.
   */
  billing_profile_id?: string | null;
  billing_profile_source?: BillingProfileSource | null;
  /** Provenance for automatic discounts/true-ups and manual adjustments. */
  adjustment_source_kind?: AdjustmentSourceKind | null;
  /** Stable source id (discount id or contract-change id) for automatic lines. */
  adjustment_source_id?: string | null;
  /** Source revision claimed by this settlement; re-validated on draft refresh. */
  adjustment_source_revision?: number | null;
  /** Scope an automatic discount resolved against. */
  adjustment_scope?: AdjustmentScope | null;
  /** Eligible base used to derive the amount (integer minor units). */
  adjustment_base_amount?: number | null;
  /** Human-readable calculation reason for the adjustment line. */
  adjustment_reason?: string | null;
  /** Authoring facts for manually entered adjustment lines. */
  manual_line_metadata?: ManualLineMetadata | null;
  client_contract_id?: string | null; // Reference to the client contract assignment
  contract_name?: string; // Contract name
  is_bundle_header?: boolean; // Whether this item is a contract group header
  parent_item_id?: string; // Reference to the parent contract group header item
  created_by?: string;
  updated_by?: string;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
  // External tax fields (populated when tax is calculated by external accounting system)
  /** Tax amount calculated by external accounting system (in cents) */
  external_tax_amount?: number;
  /** Tax code from external accounting system */
  external_tax_code?: string;
  /** Tax rate from external accounting system */
  external_tax_rate?: number;
}

export type DiscountType = 'percentage' | 'fixed';

/** What produced an invoice adjustment line. */
export type AdjustmentSourceKind = 'discount' | 'contract_change' | 'manual_adjustment';
/** Which charges an automatic discount resolves against. */
export type AdjustmentScope = 'invoice' | 'contract' | 'service' | 'item';

/**
 * Authoring facts for a manually entered adjustment line, kept separate from
 * the resolved monetary values so a partial-period line such as
 * "3 × $100 × 15/30" stays intelligible after it is priced.
 */
export interface ManualLineMetadata {
  /** Partial-period calculator inputs (contracted, not resolved). */
  partialPeriod?: ManualPartialPeriodMetadata;
  /** Optional freeform note explaining the adjustment. */
  reason?: string;
  /** Source true-up rows operator explicitly chose to overlap. */
  confirmed_overlap_item_ids?: string[];
  [key: string]: unknown;
}

export interface ManualPartialPeriodMetadata {
    version: 1;
    source_kind: 'invoice_charge';
  source_item_id: string;
  contract_line_id?: string | null;
    direction: 'increase' | 'decrease';
    effective_date: string;
    source_period_start: string;
    source_period_end: string;
    /** Unit delta retained at invoice_charges.quantity precision (0.01). */
    units: number;
    /** Original source rate in integer currency minor units per unit. */
    source_unit_price_minor: number;
    /** Date-derived coverage inputs. */
    covered_days: number;
    full_period_days: number;
    /** Server-validated row amount (minor units), equals rounded quantity × stored rate. */
    resolved_amount_minor?: number;
}

/**
 * Interface for adding manual items to an invoice
 */
// export interface IManualInvoiceItem {
//   description: string;
//   quantity: number;
//   item_id: string;
//   rate: number;
//   service_id?: string;
//   discount_type?: DiscountType;
//   discount_percentage?: number;
//   applies_to_item_id?: string;
// }

/**
 * Request interface for adding manual items to an existing invoice
 */
export interface IAddManualItemsRequest {
  invoice_id: string;
  items: IInvoiceCharge[];
}

// Temporary alias to avoid breaking external imports during the rename rollout.
export type IInvoiceItem = IInvoiceCharge;

export type BlockType = 'text' | 'dynamic' | 'image';

export interface LayoutBlock {
  block_id: string;
  type: BlockType;
  content: string;
  grid_column: number;
  grid_row: number;
  grid_column_span: number;
  grid_row_span: number;
  styles: Record<string, string>;
}

export type ParsedTemplate = {
  sections: Section[];
  globals: Calculation[];
};

export type InvoiceTemplateSource = 'standard' | 'custom';

export interface IInvoiceTemplate extends TenantEntity {
  template_id: string;
  name: string;
  version: number;
  templateAst?: TemplateAst | null;
  isStandard?: boolean;
  isClone?: boolean;
  is_default?: boolean; // Legacy flag retained for compatibility
  isTenantDefault?: boolean;
  templateSource?: InvoiceTemplateSource;
  standard_invoice_template_code?: string;
  selectValue?: string;
  created_at?: ISO8601String; // Added timestamp
  updated_at?: ISO8601String; // Added timestamp
}

export interface GlobalCalculation {
  type: 'calculation';
  name: string;
  expression: {
      operation: string;
      field: string;
  };
  isGlobal: boolean;
}

export interface Field extends BaseTemplateElement {
  type: 'field';
  name: string;
}

export interface Group extends BaseTemplateElement {
  type: 'group';
  name: string;
  groupBy: string;
  aggregation?: 'sum' | 'count';
  aggregationField?: string;
  showDetails?: boolean;
}

export interface Calculation extends BaseTemplateElement {
  type: 'calculation';
  name: string;
  expression: {
    operation: 'sum' | 'count' | 'avg';
    field: string;
  };
  isGlobal: boolean;
  listReference?: string;
}

export interface Style extends BaseTemplateElement {
  type: 'style';
  elements: string[];
  props: Record<string, string | number>;
}

export interface StaticText extends BaseTemplateElement {
  type: 'staticText';
  id?: string;
  content: string;
}

export interface Conditional extends BaseTemplateElement {
  type: 'conditional';
  condition: {
    field: string;
    op: '==' | '!=' | '>' | '<' | '>=' | '<=';
    value: string | number | boolean;
  };
  content: TemplateElement[];
}

export type TemplateElement = Field | Group | Calculation | Style | Conditional | List | StaticText;

export interface BaseTemplateElement {
  type: string;
  position?: {
    column: number;
    row: number;
  };
  span?: {
    columnSpan: number;
    rowSpan: number;
  };
}

export interface List extends BaseTemplateElement {
  type: 'list';
  name: string;
  groupBy?: string;
  content: TemplateElement[];
}

export interface Section extends TenantEntity {
  type: 'header' | 'items' | 'summary';
  grid: {
    columns: number;
    minRows: number;
  };
  content: TemplateElement[];
}

export interface LayoutSection {
  id: string;
  name: string;
  layout: LayoutBlock[];
  grid_rows: number;
  grid_columns: number;
  order_number: number;
}

export interface DraggableLayoutBlock extends LayoutBlock {
  section: 'header' | 'lists' | 'footer';
}

export interface ICustomField {
  field_id: string;
  name: string;
  type: 'text' | 'number' | 'date' | 'boolean';
  default_value?: any;
}

export interface IInvoiceAnnotation {
  annotation_id: string;
  invoice_id: string;
  user_id: string;
  content: string;
  is_internal: boolean;
  created_at: Date;
}

export interface IInvoiceDesignerState {
  currentTemplate: IInvoiceTemplate;
  availableFields: Array<ICustomField | string>;
  conditionalRules: Array<IConditionalRule>;
}

export interface IConditionalRule {
  rule_id: string;
  condition: string;
  action: 'show' | 'hide' | 'format';
  target: string;
  format?: any;
}

/**
 * Advisory note on a successful preview: the client (or the profile the
 * invoice bills) has no address to email the invoice to, so it can be
 * generated but not sent or paid online until one is set.
 */
export interface InvoiceBillingEmailWarning {
  code: 'NO_BILLING_EMAIL';
  params: { clientName: string };
}

/**
 * Known, safe recurring-invoice failure codes that may cross the action boundary
 * for localized, actionable UI remediation. Absent for unknown/internal failures,
 * which keep the generic error string. Only allowlisted codes belong here.
 */
export type RecurringInvoiceFailureCode =
  | 'BILLING_PROFILE_NOT_FOUND'
  | 'BILLING_PROFILE_MISMATCH'
  | 'NO_BILLING_EMAIL'
  | 'TIME_APPROVAL_REQUIRED'
  | 'USAGE_RECORDS_MISSING'
  | 'USAGE_CALCULATION_ERROR'
  | 'FIXED_LINE_RATE_UNRESOLVED'
  | 'FIXED_LINE_NO_SERVICES'
  | 'USAGE_PERIOD_TOTAL_STALE'
  | 'RECURRING_PRICING_STALE'
  | 'SOURCE_CHANGED'
  | 'RECURRING_PERIODS_NOT_MATERIALIZED'
  | 'NO_ACTIVE_CONTRACT_LINES'
  | 'NOTHING_TO_BILL'
  | 'NO_TAX_RATE'
  | 'INVALID_DEFAULT_TAX_RATE'
  | 'UNEXPECTED';

/**
 * The previewed period-total identity a caller passes back to generation so
 * finalization consumes exactly the report — and the price — the preview
 * showed. Revision alone cannot see a delete + re-report (revisions restart on
 * the new row) or a pricing/configuration change that reprices the same
 * revision; the content fields (row id, quantity, priced amount) close both
 * gaps.
 */
export interface IExpectedUsagePeriodTotal {
  billingInputsHash?: string;
  clientContractLineId: string;
  serviceId: string;
  periodStart: ISO8601String;
  periodEnd: ISO8601String;
  revision: number;
  /** Row identity of the previewed total; detects delete + re-report. */
  periodTotalId?: string;
  /** Service configuration the total reports against (for correction UIs). */
  configId?: string;
  /** Billable quantity the preview priced (after minimums). */
  quantity?: number;
  /** Net amount in minor units the preview priced; detects repricing. */
  totalCents?: number;
}

/**
 * Recurring pricing source bound to the obligation it priced, so preview can
 * hand the exact reviewed revision/catalog identity back to generation.
 */
export interface IExpectedRecurringPricingSource extends IRecurringPricingSource {
  clientContractLineId: string | null;
  configId: string | null;
  serviceId: string;
  servicePeriodStart: ISO8601String | null;
  servicePeriodEnd: ISO8601String | null;
  quantity: number;
}

export type PreviewInvoiceResponse = {
  success: true;
  data: WasmInvoiceViewModel; // Use the imported ViewModel alias
  /**
   * Usage-billed services in the previewed window whose due service period has
   * no eligible usage record. Present when the preview still has other charges;
   * a preview with no charges at all fails with USAGE_RECORDS_MISSING instead.
   */
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
  /**
   * Full previewed identity of every period-total-backed usage charge, for the
   * caller to hand back to generation (expectedUsagePeriodTotals) so
   * finalization refuses when a report or its pricing changed after preview.
   */
  expectedUsagePeriodTotals?: IExpectedUsagePeriodTotal[];
  /**
   * Reviewed recurring revision/catalog sources for every scheduled
   * product/license/unit-service charge, to hand back to generation
   * (expectedRecurringPricingSources) so finalization refuses when the revision
   * or its inherited catalog price changed after preview.
   */
  expectedRecurringPricingSources?: IExpectedRecurringPricingSource[];
  /** Set when the billed client/profile has no address to email the invoice to. */
  billingEmailWarning?: InvoiceBillingEmailWarning;
  /** The billing profile the invoice would be issued for. */
  billingProfileId?: string;
} | {
  success: false;
  error: string;
  executionIdentityKey?: string;
  /** Safe, known failure code so the UI can render localized guidance. */
  code?: RecurringInvoiceFailureCode;
  /** Interpolation values for the localized failure copy (e.g. clientName). */
  params?: Record<string, string>;
  /**
   * Structured per-service diagnoses for coded usage failures
   * (USAGE_RECORDS_MISSING / USAGE_CALCULATION_ERROR), so an all-unreported
   * or all-error window still offers inline remediation (report a period
   * count, record usage for the exact period) instead of a flat sentence.
   */
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
};

export type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'overdue' | 'cancelled' | 'pending' | 'prepayment' | 'partially_applied';

export interface InvoiceStatusMetadata {
  label: string;
  description: string;
  /**
   * Indicates whether this status should be included in the default set of invoices
   * when generating accounting exports or similar downstream processes.
   */
  isDefaultForAccountingExport?: boolean;
}

export const INVOICE_STATUS_VALUES: ReadonlyArray<InvoiceStatus> = [
  'draft',
  'sent',
  'paid',
  'overdue',
  'cancelled',
  'pending',
  'prepayment',
  'partially_applied',
] as const;

export const INVOICE_STATUS_LABEL_DEFAULTS: Record<InvoiceStatus, string> = {
  draft: 'Draft',
  sent: 'Sent',
  paid: 'Paid',
  overdue: 'Overdue',
  cancelled: 'Cancelled',
  pending: 'Pending',
  prepayment: 'Prepayment',
  partially_applied: 'Partially applied',
};

export const INVOICE_STATUS_DESCRIPTION_DEFAULTS: Record<InvoiceStatus, string> = {
  draft: 'Work-in-progress invoices that have not been sent to the customer',
  sent: 'Invoices that have been finalized and sent to the customer',
  paid: 'Fully paid invoices ready for reconciliation',
  overdue: 'Finalized invoices that are past their due date',
  cancelled: 'Invoices that have been voided or cancelled',
  pending: 'Invoices awaiting approval or additional processing',
  prepayment: 'Advance payment or deposit invoices',
  partially_applied: 'Invoices with partial payments applied',
};

const INVOICE_STATUS_ACCOUNTING_DEFAULTS: Record<InvoiceStatus, boolean> = {
  draft: false,
  sent: true,
  paid: true,
  overdue: true,
  cancelled: false,
  pending: false,
  prepayment: true,
  partially_applied: true,
};

/**
 * @deprecated For UI rendering, use the `useInvoiceStatusOptions`, `useFormatInvoiceStatus`,
 * or `useFormatInvoiceStatusDescription` hooks from `@alga-psa/ui/hooks/useInvoiceEnumOptions`.
 * This map remains for non-UI callers that need the structural `isDefaultForAccountingExport`
 * flag and English fallback strings; do not add new UI consumers.
 */
export const INVOICE_STATUS_METADATA: Record<InvoiceStatus, InvoiceStatusMetadata> =
  INVOICE_STATUS_VALUES.reduce((acc, value) => {
    acc[value] = {
      label: INVOICE_STATUS_LABEL_DEFAULTS[value],
      description: INVOICE_STATUS_DESCRIPTION_DEFAULTS[value],
      ...(INVOICE_STATUS_ACCOUNTING_DEFAULTS[value]
        ? { isDefaultForAccountingExport: true }
        : {}),
    };
    return acc;
  }, {} as Record<InvoiceStatus, InvoiceStatusMetadata>);

export const INVOICE_STATUS_DISPLAY_ORDER: InvoiceStatus[] = [
  'sent',
  'paid',
  'partially_applied',
  'overdue',
  'prepayment',
  'pending',
  'draft',
  'cancelled'
];

export const DEFAULT_ACCOUNTING_EXPORT_STATUSES: InvoiceStatus[] = INVOICE_STATUS_DISPLAY_ORDER.filter(
  (status) => INVOICE_STATUS_METADATA[status]?.isDefaultForAccountingExport
);

export interface ICreditAllocation extends TenantEntity {
    allocation_id: string;
    transaction_id: string;
    invoice_id: string;
    amount: number;
    created_at: ISO8601String;
}

/**
 * Shape of a single `client_locations` row as referenced by invoice line
 * items on the rendered invoice view model. Mirrors `QuoteViewModelLocation`
 * from `quote.interfaces.ts` exactly; the parallel type alias is retained
 * so downstream code can refer to it as an invoice-specific concept without
 * reaching into the quote namespace.
 */
export interface InvoiceViewModelLocation {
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

/**
 * Pre-computed per-location line-item grouping for invoice templates that
 * want location "bands" (one location + address header + rows + per-location
 * subtotal). Mirrors `QuoteViewModelLocationGroup`.
 */
export interface InvoiceViewModelLocationGroup {
  location_id: string | null;
  location?: InvoiceViewModelLocation | null;
  /** Convenience fields duplicated for simpler template binding expressions. */
  name?: string | null;
  address?: string | null;
  items: IInvoiceCharge[];
  subtotal: number;
  tax: number;
  total: number;
}

/**
 * The bundle component rows of the template that renders an invoice for its
 * viewer, reduced to what a non-template surface (the client portal details
 * dialog) needs to draw them the way the template does: the table's childRows
 * and which of its column ids plays each line-item role.
 */
export interface InvoiceBundleRowsLayout {
  columnIds: { description: string; quantity: string; unitPrice: string; total: string };
  childRows: TemplateChildRows;
}

export interface InvoiceViewModel extends InvoiceTermSnapshot {
  invoice_number: string;
  /** See IInvoice.invoice_number_source. */
  invoice_number_source?: 'alga' | 'pending_external' | 'external';
  client_id: string;
  po_number?: string | null;
  /** Payment-method snapshot key; see IInvoice.payment_method. */
  payment_method?: string | null;
  client_contract_id?: string | null;
  client: {
    /**
     * Who the invoice is billed to: the billing profile's bill-to name when it
     * carries one, otherwise the client's own name.
     */
    name: string;
    logo: string;
    address: string;
  };
  /** The billing profile this invoice bills; NULL for a pre-profile invoice. */
  billing_profile_id?: string | null;
  billing_profile_name?: string | null;
  /**
   * True only when the client holds more than one billing profile — the one
   * condition every profile surface renders behind (D6).
   */
  client_has_multiple_billing_profiles?: boolean;
  contact: {
    name: string;
    address: string;
  };
  tenantClient?: {
    name: string | null;
    address: string | null;
    logoUrl: string | null;
  } | null;
  invoice_date: DateValue;
  invoice_id: string;
  due_date: DateValue;
  status: InvoiceStatus;
  currencyCode: string;
  subtotal: number;
  tax: number;
  total: number;
  total_amount: number;
  invoice_charges: IInvoiceCharge[];
  service_period_start?: DateValue | null;
  service_period_end?: DateValue | null;
  custom_fields?: Record<string, any>;
  finalized_at?: DateValue;
  credit_applied: number;
  billing_cycle_id?: string;
  is_manual: boolean;
  /**
   * Monotonic token bumped by every manual adjustment save. The editor sends
   * the revision it loaded; a stale value is rejected instead of overwriting a
   * newer edit.
   */
  draft_adjustment_revision?: number;
  /** Financial-document identity, stamped at finalization. */
  invoice_type?: 'standard' | 'credit_note' | 'prepayment' | null;
  is_prepayment?: boolean;
  tax_source?: 'internal' | 'external' | 'pending_external';
  recurring_execution_window_kind?: InvoiceRecurringExecutionWindowKind | null;
  recurring_cadence_source?: InvoiceRecurringCadenceSource | null;
  recurring_service_period_start?: ISO8601String | null;
  recurring_service_period_end?: ISO8601String | null;
  recurring_invoice_window_start?: ISO8601String | null;
  recurring_invoice_window_end?: ISO8601String | null;
  /**
   * Pre-computed location groupings for invoice templates and UI surfaces
   * that want per-location bands. When charges span only one location
   * (or none), this may be empty.
   */
  groups_by_location?: InvoiceViewModelLocationGroup[];
  /**
   * True when invoice_charges span ≥2 distinct locations — a convenience
   * flag for auto-branching between flat and grouped layouts.
   */
  has_multiple_locations?: boolean;
  /**
   * Bundle component row layout of the viewer's resolved template; set for
   * client-portal reads whose template renders component rows (PRD R7).
   */
  bundle_rows_layout?: InvoiceBundleRowsLayout | null;
}
