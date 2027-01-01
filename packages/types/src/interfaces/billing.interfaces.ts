import { TenantEntity } from './index';
import type { ISO8601String } from '../lib/temporal';
import type { CadenceOwner } from './recurringTiming.interfaces';
import type { FixedPricingBasis } from './contractLineServiceConfiguration.interfaces';

export interface IBillingPeriod extends TenantEntity {
  startDate: ISO8601String;
  endDate: ISO8601String;
}

/**
 * Which step of the billing-profile resolution chain produced a charge's
 * profile. Ordered most- to least-specific; the chain always terminates at
 * `client_default`. Mirrors the CHECK constraint on
 * `invoice_charges.billing_profile_source`.
 */
export type BillingProfileSource =
  | 'explicit'
  | 'contract_line'
  | 'contract'
  | 'work_item'
  | 'client_default';

export const BILLING_PROFILE_SOURCES: readonly BillingProfileSource[] = [
  'explicit',
  'contract_line',
  'contract',
  'work_item',
  'client_default',
] as const;

/**
 * How a time entry's contract line was chosen. Mirrors the CHECK constraint on
 * `time_entries.contract_line_source`.
 */
export type ContractLineSource =
  | 'explicit'
  | 'auto_unique_service'
  | 'auto_bucket_overlay'
  | 'auto_billing_profile'
  | 'unresolved'
  | 'reconciled_at_generation';

export const CONTRACT_LINE_SOURCES: readonly ContractLineSource[] = [
  'explicit',
  'auto_unique_service',
  'auto_bucket_overlay',
  'auto_billing_profile',
  'unresolved',
  'reconciled_at_generation',
] as const;

/**
 * Why the contract-line resolver reached its answer. Distinct from
 * `ContractLineSource`, which records the answer's provenance on the entry:
 * several reasons collapse to `unresolved`, and the reason is what tells a
 * biller whether catalog pricing is honest (`no_match`) or wrong (`ambiguous`).
 */
export type ContractLineSelectionReason =
  | 'single_candidate'
  | 'bucket_overlay'
  | 'billing_profile'
  | 'ambiguous'
  | 'no_match'
  | 'error';

export const CONTRACT_LINE_SOURCE_BY_SELECTION_REASON: Record<
  ContractLineSelectionReason,
  ContractLineSource
> = {
  single_candidate: 'auto_unique_service',
  bucket_overlay: 'auto_bucket_overlay',
  billing_profile: 'auto_billing_profile',
  ambiguous: 'unresolved',
  no_match: 'unresolved',
  error: 'unresolved',
};

export interface IUserCostRate extends TenantEntity {
  rate_id: string;
  user_id: string | null;
  cost_rate: number;
  effective_from: ISO8601String;
  effective_to: ISO8601String | null;
  created_at?: ISO8601String | Date;
  updated_at?: ISO8601String | Date;
  created_by?: string | null;
}

export interface IFixedPriceCharge extends IBillingCharge, TenantEntity {
  /** One-time ticket charge, not a recurring contract obligation. */
  ticket_fixed_fee_id?: string;
  ticket_fixed_fee_updated_at?: string;
  serviceId?: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  type: 'fixed';
  enable_proration?: boolean;
  billing_cycle_alignment?: string;
  // New fields for detailed allocation tracking (V1)
  config_id?: string; // UUID from contract_line_service_configuration
  base_rate?: number; // The contract line's base rate (NUMERIC)
  fmv?: number; // Calculated FMV for allocation (INTEGER cents)
  proportion?: number; // Calculated proportion (NUMERIC)
  allocated_amount?: number; // Calculated allocated amount (INTEGER cents)
  /**
   * Presentation only (bundle component snapshot): the configured/revision
   * quantity before the `|| 1` clamp applied to detail rows. Never affects amounts.
   */
  raw_quantity?: number | null;
  /** Presentation only: how this service is priced inside its Fixed line. */
  pricing_basis?: 'unit' | 'bundle';
  // taxAllocationDetails?: any[]; // Removed in favor of direct fields and new tables
}

/**
 * Immutable, renderer-safe snapshot of the source work item behind one billed
 * time entry, captured at invoice generation and persisted on the
 * `invoice_time_entries` link row (`work_item_snapshot`, nullable jsonb).
 *
 * Finalized invoices and their PDFs render from this snapshot only — never
 * from the live ticket or time entry — so later edits to the source records
 * cannot change an issued invoice. Invoices generated before the snapshot
 * existed have NULL here and simply render without ticket-level detail
 * (no backfill from mutable data, by design).
 *
 * Customer-visibility rule: only the ticket's own title and description are
 * captured. Internal comments and time-entry notes are never included.
 */
export type InvoiceTimeRateKind = 'uniform' | 'mixed' | 'unknown';
export type InvoiceTimeEntrySnapshot = InvoiceTimeEntrySnapshotData & (
  | { version: 1 }
  | { version: 2; rateKind: InvoiceTimeRateKind; uniformRate: number | null }
);

export interface InvoiceTimeEntrySnapshotData {
  /** 'ticket' | 'project_task' | 'ad_hoc' provenance of the billed time. */
  workItemType: 'ticket' | 'project_task' | 'ad_hoc' | null;
  /** Ticket id or project-task id, preserved for traceability. */
  workItemId: string | null;
  ticketNumber: string | null;
  /** Ticket title or project-task name. */
  title: string | null;
  /** Customer-visible ticket description (never internal notes/comments). */
  description: string | null;
  /** ISO date the billed work started. */
  entryDate: string | null;
  /** Billed duration in whole minutes, after minimum/rounding rules. */
  billedMinutes: number;
  /** Historical base rate; never proof of a uniform effective rate. */
  rate: number;
  /** Net (pre-tax) amount in minor currency units. */
  netAmount: number;
  serviceId: string | null;
  serviceName: string | null;
  /**
   * Present when the entry was billed as two lines (regular hours at the
   * base rate, overtime hours at the overtime rate). Each line links the
   * entry with its own snapshot; this names the segment that line covers.
   */
  segment?: 'regular' | 'overtime';
}

export interface ITimeBasedCharge extends IBillingCharge, TenantEntity {
  serviceId: string;
  serviceName: string;
  userId: string;
  duration: number;
  rate: number;
  total: number;
  type: 'time';
  entryId: string; // Added field for source time entry ID
  /**
   * Set when an overtime entry is billed as two lines (regular hours at the
   * base rate, overtime hours at the overtime rate); both share `entryId`.
   */
  timeSegment?: 'regular' | 'overtime';
  /**
   * Set when the line carries a cadence Prepaid Block: this is the time the
   * block did not cover, billed at the line's hourly rate in arrears. Drives
   * the "(over prepaid block)" suffix on the invoice line.
   */
  overPrepaidBlock?: boolean;
  /**
   * Work-item snapshot persisted to `invoice_time_entries.work_item_snapshot`
   * when this charge is invoiced. Renderer-only metadata: it must never feed
   * the canonical charge description or accounting exports.
   */
  workItemSnapshot?: InvoiceTimeEntrySnapshot | null;
  write_down_amount?: number;
  write_down_reason?: 'project_cap';
}

export interface IUsageBasedCharge extends IBillingCharge, TenantEntity {
  serviceId: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  type: 'usage';
  usageId: string; // Added field for source usage record ID
  /**
   * Set when the charge was produced from a period-total report rather than a
   * dated additive usage entry. The value is the usage_period_totals row id
   * and its revision at compute time; invoice persistence consumes exactly
   * that revision and never the usage_tracking table.
   */
  usagePeriodTotalId?: string;
  usagePeriodTotalRevision?: number;
}

type ChargeType = 'fixed' | 'time' | 'usage' | 'bucket' | 'product' | 'license' | 'project_milestone' | 'project_deposit' | 'hour_block' | 'prepaid_block';
export interface IRecurringChargeDetailPeriod {
  servicePeriodStart?: ISO8601String | null;
  servicePeriodEnd?: ISO8601String | null;
  billingTiming?: 'arrears' | 'advance' | null;
}
export interface IBillingCharge extends TenantEntity {
  unit_code?: string | null;
  unit_label?: string | null;
  type: ChargeType;
  serviceId?: string;
  config_id?: string;
  client_contract_line_id?: string; // Link back to the specific contract line assignment
  serviceName: string;
  rate: number;
  total: number;
  quantity?: number;
  duration?: number;
  userId?: string;
  tax_amount: number;
  tax_rate: number;
  tax_region?: string;
  is_taxable?: boolean;
  /**
   * True when the engine deliberately treats this charge as non-taxable by
   * configuration (e.g. a project milestone marked non-taxable), as opposed to
   * a service that merely has no internal tax rate. Delegated-tax invoices keep
   * such lines non-taxable.
   */
  non_taxable_explicit?: boolean;
  client_contract_id?: string; // Reference to the client contract assignment
  contract_name?: string; // Contract name
  location_id?: string | null;
  /**
   * Billing profile this charge is attributed to, resolved through the
   * five-step chain. Null only in contexts that never persist charges (the
   * contract simulator); production generation always resolves one.
   */
  billing_profile_id?: string | null;
  billing_profile_source?: BillingProfileSource | null;
  /**
   * Set only on charges the engine could not attach to a contract line.
   * `no_match` means no contract covers the service, so catalog pricing is
   * honest; anything else means one does and the line could not be picked, so
   * catalog pricing is wrong and needs an explicit decision.
   */
  unresolved_reason?: ContractLineSelectionReason | null;
  servicePeriodStart?: ISO8601String;
  servicePeriodEnd?: ISO8601String;
  servicePeriodRecordId?: string | null;
  billingTiming?: 'arrears' | 'advance';
  recurringDetailPeriods?: IRecurringChargeDetailPeriod[];
  /**
   * Effective recurring pricing provenance for a charge priced by a scheduled
   * quantity/price revision (product, license or unit-priced service). Present
   * only when a revision applied. Carried through preview, persisted on the
   * invoice detail, and used to reject generation after the reviewed revision or
   * its catalog source changed.
   */
  recurringPricingSource?: IRecurringPricingSource | null;
  /**
   * Set on the one-time mid-period quantity true-up line. Carries the companion
   * provenance contract (source kind, revision id + version, affected period and
   * reason) so generation can persist a source-linked row and reconcile it
   * instead of duplicating on regeneration.
   */
  contractChangeAdjustment?: IContractChangeAdjustmentSource | null;
  /**
   * Set when the charge's source evidence (approved time) is dated inside a
   * service period that an issued invoice already closed. The charge bills on
   * this invoice and reports the period of the invoice that closed it; it never
   * claims this invoice's recurring service period.
   */
  lateForServicePeriod?: ILateServicePeriodSource | null;
}

/**
 * Approved, uninvoiced hourly time dated inside a service period an issued
 * invoice already closed. `next_invoice`: bills on the line's next invoice.
 * `outside_lookback`: older than the lookback; listed for the operator but not billed.
 */
export interface ILateHourlyTimeNotice {
  entryId: string;
  clientId: string;
  clientName: string | null;
  contractLineId: string;
  contractLineName: string | null;
  serviceName: string | null;
  workItemLabel: string | null;
  technicianName: string | null;
  workDate: ISO8601String;
  billableMinutes: number;
  closedPeriodStart: ISO8601String;
  closedPeriodEnd: ISO8601String;
  closedByInvoiceNumber: string | null;
  closedByInvoiceStatus: string | null;
  disposition: 'next_invoice' | 'outside_lookback';
}

/**
 * Uninvoiced work assigned to an inactive (removed or deactivated) contract line:
 * no invoice reads it until the line is active again.
 */
export interface IInactiveLineWorkNotice {
  kind: 'time' | 'usage';
  recordId: string;
  clientId: string;
  clientName: string | null;
  contractLineId: string;
  contractLineName: string | null;
  serviceName: string | null;
  workItemLabel: string | null;
  technicianName: string | null;
  workDate: ISO8601String;
  /** Billable minutes no prepaid block covers, or usage units. */
  quantity: number;
  unitOfMeasure: string | null;
  disposition: 'line_inactive';
}

export interface ILateServicePeriodSource {
  /** Inclusive start of the closed service period the evidence is dated in. */
  servicePeriodStart: ISO8601String;
  /** Inclusive end of that period. */
  servicePeriodEnd: ISO8601String;
  /** The invoice that closed that period. */
  closedByInvoiceId: string | null;
}

export interface IContractChangeAdjustmentSource {
  adjustmentId: string;
  sourceKind: 'contract_change';
  revisionId: string;
  /** Revision version at time of settlement; generation rejects a changed source. */
  revisionVersion: number;
  /** Affected canonical period, half-open [start, end). */
  periodStart: string;
  periodEnd: string;
  /** Signed minor units: positive charge, negative credit. */
  amountCents: number;
  reason: string;
  /** Standing quantity that begins at the next boundary. */
  newQuantity: number;
  previousQuantity: number;
  quantityDelta: number;
  unitRateCents: number;
  coveredDays: number;
  fullPeriodDays: number;
}

export interface IRecurringPricingSource {
  revisionId: string;
  version: number;
  pricePolicy: 'override' | 'catalog';
  unitRateCents: number | null;
  /** Canonical service-period boundary the revision took effect at. */
  effectivePeriodStart: string;
  /** `service_prices` row that supplied a catalog-policy rate, when applicable. */
  catalogPriceId?: string | null;
  catalogEffectiveDate?: string | null;
}

export interface IDiscount extends TenantEntity {
  discount_id: string;
  discount_name: string;
  discount_type: 'percentage' | 'fixed';
  value: number;
  amount?: number;
  /**
   * Explicit eligible scope. Null preserves the legacy invoice-wide behavior
   * (a contract-line link stays an eligibility trigger, not an implicit
   * narrowing). Set by configured automatic discounts that opt into a scope.
   */
  scope?: 'invoice' | 'contract' | 'service' | 'item' | null;
  /** Contract assignment a `contract`-scoped discount resolves against. */
  client_contract_id?: string | null;
  /** Contract line a legacy/eligibility-linked discount is associated with. */
  contract_line_id?: string | null;
  /** Service a `service`-scoped discount resolves against. */
  scope_service_id?: string | null;
  /** Charge item an `item`-scoped discount resolves against. */
  applies_to_item_id?: string | null;
  /** Persisted evaluation order; lower runs first. */
  priority?: number | null;
}

export interface IAdjustment extends TenantEntity {
  description: string;
  amount: number;
}

/**
 * Usage billing is record-driven: only explicit period-dated usage_tracking
 * records (additive mode) or an explicit usage_period_totals report
 * (period-total mode) create charges. When a usage-billed service has no
 * eligible report in a due service period, the engine reports it here instead
 * of silently producing nothing — absence of a report means "unreported",
 * never an implicit zero and never an automatic recurring baseline.
 */
export type UsageServicePeriodDiagnosis =
  | 'missing_usage'
  | 'unreported'
  | 'explicit_zero'
  | 'billable'
  | 'already_invoiced'
  | 'minimum_raised_zero'
  | 'attribution_excluded'
  | 'calculation_error';

export interface IUsageServicePeriodStatus {
  client_contract_line_id: string;
  contract_line_name?: string;
  service_id: string;
  service_name: string | null;
  config_id?: string | null;
  service_period_start: ISO8601String;
  service_period_end: ISO8601String;
  status: UsageServicePeriodDiagnosis;
  /**
   * Configured minimum for the service. In additive mode a positive minimum is
   * a floor applied only when an explicit usage record exists for the period;
   * it never creates a charge on its own. In period-total mode the same floor
   * is applied once to the reported total.
   */
  minimum_usage: number;
  /**
   * Measurement mode of the service configuration for the reported period.
   * Lets callers phrase the next action correctly ("Report a period total"
   * versus "Add consumption").
   */
  measurement_mode?: 'additive' | 'period_total' | null;
  /**
   * Reported quantity when the period carries an explicit report (including an
   * explicit zero). Absent when the period is simply unreported.
   */
  quantity?: number | null;
  /**
   * Billable quantity after pricing rules (per-entry/per-total minimum) when a
   * report exists. Differs from quantity when a minimum raised an explicit
   * zero; a minimum alone never turns an absent report into a charge.
   */
  billable_quantity?: number | null;
  /** Period-total row revision, when the report is a period total. */
  revision?: number | null;
  /** The reported amount would raise a minimum: billable exceeds reported. */
  minimum_applied?: boolean;
}

export interface IBillingResult extends TenantEntity {
  expectedUsagePeriodTotals?: import('./invoice.interfaces').IExpectedUsagePeriodTotal[];
  charges: IBillingCharge[];
  totalAmount: number;
  discounts: IDiscount[];
  adjustments: IAdjustment[];
  finalAmount: number;
  currency_code: string;
  /**
   * Usage-billed services in the calculated window whose due service period
   * has no eligible usage record. Lets invoice preview distinguish
   * "no eligible usage records for this period" from a valid zero-usage
   * record and from calculation errors.
   */
  usageServicePeriodStatuses?: IUsageServicePeriodStatus[];
  /**
   * Fixed-fee contract lines that could not be priced (no resolvable rate, or
   * a rate with no service to bill it on). A line listed here is NOT billed by
   * this result, and previewing/generating from it must be refused with the
   * blocker's coded reason (FIXED_LINE_RATE_UNRESOLVED / FIXED_LINE_NO_SERVICES) — never
   * shortened silently. A line whose rate legitimately resolves to zero is not
   * listed.
   */
  fixedLineBlockers?: IFixedLineBlocker[];
  /**
   * Typed reason why this calculation produced no billable charges or refused
   * the window, so callers can map by code instead of string-matching sentences.
   */
  emptyReason?: IBillingResultEmptyReason;
  /**
   * Dependent-only marketplace billing holds (EE) for explicitly bound contract
   * items whose required quantity or derived-price evidence was unavailable,
   * stale, overlapping, or had conflicting identity claims. Absent when no
   * active derived holds exist (and always absent in CE).
   */
  marketplaceBillingHolds?: IMarketplaceBillingHold[];
}

export type BillingResultEmptyReasonCode =
  | 'NO_BILLABLE_ACTIVITY'
  | 'RECURRING_PERIODS_NOT_MATERIALIZED'
  | 'NO_ACTIVE_CONTRACT_LINES'
  | 'USAGE_RECORDS_MISSING'
  | 'USAGE_CALCULATION_ERROR'
  | 'FIXED_LINE_RATE_UNRESOLVED'
  | 'FIXED_LINE_NO_SERVICES'
  | 'ALREADY_INVOICED';

export interface IBillingResultEmptyReason {
  code: BillingResultEmptyReasonCode;
  message?: string;
  periodStart?: ISO8601String;
  periodEnd?: ISO8601String;
}

export interface IMarketplaceBillingHoldReason {
  readonly code: string;
  readonly message: string;
  readonly affectsQuantityMutation: boolean;
  readonly affectsDerivedCharge: boolean;
  readonly evidenceRefs: readonly string[];
  readonly conflictingSubjectKeys?: readonly string[];
  readonly candidateClientIds?: readonly string[];
  readonly overlappingBindingIds?: readonly string[];
}

export interface IMarketplaceBillingHold {
  readonly bindingId: string;
  readonly clientId: string;
  readonly clientContractId: string;
  readonly contractLineId: string;
  readonly serviceId: string;
  readonly configId: string | null;
  readonly quantityAuthority: 'cost_only' | 'contracted' | 'procured' | 'assigned';
  readonly measure: string;
  readonly unitOfMeasure: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly isHeld: boolean;
  readonly quantityMutationHeld: boolean;
  readonly derivedChargeHeld: boolean;
  readonly eligibleForBilling: boolean;
  readonly holdReasons: readonly IMarketplaceBillingHoldReason[];
  readonly lastGoodEvidence: {
    readonly quantity: Record<string, unknown> | null;
    readonly price: Record<string, unknown> | null;
  };
}

export type FixedLineBlockerCode =
  | 'FIXED_LINE_RATE_UNRESOLVED'
  | 'FIXED_LINE_NO_SERVICES';

export interface IFixedLineBlocker {
  /**
   * FIXED_LINE_RATE_UNRESOLVED: the line has no resolvable rate.
   * FIXED_LINE_NO_SERVICES: the line has a rate but no service to bill it on.
   */
  code: FixedLineBlockerCode;
  message: string;
  contractLineId: string;
  contractLineName: string;
}

export interface IClientContractLine extends TenantEntity {
  client_contract_line_id: string;
  client_id: string;
  contract_line_id: string;
  template_contract_line_id?: string;
  billing_timing?: 'arrears' | 'advance';
  cadence_owner?: CadenceOwner;
  service_category?: string;
  service_category_name?: string; // Added field from join with service_categories
  start_date: ISO8601String;
  end_date: ISO8601String | null;
  is_active: boolean;
  currency_code?: string;
  custom_rate?: number;
  enable_proration?: boolean;
  billing_cycle_alignment?: 'start' | 'end' | 'prorated';
  client_contract_id?: string; // Reference to the client contract assignment
  /**
   * Provenance-only metadata from the source template assignment.
   * Never use this as a live runtime contract lookup key.
   */
  template_contract_id?: string | null;
  contract_id?: string; // Reference to the contract (for pricing schedule lookups)
  // Added fields from join with contract_lines
  contract_line_name?: string;
  contract_line_type?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket' | string;
  billing_frequency?: string;
  contract_name?: string; // Contract name (added dynamically for contract-associated contract lines)
  location_id?: string | null;
  is_system_managed_default?: boolean;
  /** contract_lines.billing_profile_id — step 2 of the resolution chain. */
  billing_profile_id?: string | null;
  /** client_contracts.billing_profile_id — step 3 of the resolution chain. */
  contract_billing_profile_id?: string | null;
  /**
   * `clients.billing_cycle` of the owning client, when the reader joined it.
   * Under client cadence this — not `billing_frequency` — is the period the
   * line is billed on, so a screen that states a frequency needs it.
   */
  client_billing_cycle?: string | null;
}

export interface IClientContractLineCycle extends TenantEntity {
  billing_cycle_id?: string;
  client_id: string;
  billing_cycle: string;
  effective_date: ISO8601String;
  period_start_date: ISO8601String;
  period_end_date: ISO8601String; // Exclusive - equals start of next period
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
  tenant: string;
}

export interface IServiceCategory extends TenantEntity {
  category_id: string | null;
  category_name: string;
  description?: string;
  display_order?: number;
}

export interface IStandardServiceCategory {
  id: string;
  category_name: string;
  description?: string | null;
  display_order: number;
}

export interface IProductCharge extends IBillingCharge, TenantEntity {
  serviceId: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  type: 'product';
  material_source_type?: 'ticket' | 'project';
  material_source_id?: string;
  material_source_updated_at?: string;
}

/**
 * Up-front Prepaid Block invoice line, produced from a scheduled
 * `contract_line_block_issuances` row (plan D2). `total` is authoritative at
 * `block_price`; `quantity` is the block size in hours and `rate` is the price
 * per hour rounded to whole minor units, so quantity x rate may differ from
 * `total` by rounding (invoice_charges.quantity is numeric(14,6), unit_price a
 * bigint; downstream export reconciles the pair against the amount).
 * Persisting the charge also creates the pending contract hour block.
 */
export interface IPrepaidBlockCharge extends IBillingCharge, TenantEntity {
  type: 'prepaid_block';
  /**
   * The scheduled consumption-mode issuance this charge bills. Null for a
   * cadence block, which has no issuance: the recurring service period
   * (`servicePeriodRecordId`) it bills is its identity.
   */
  issuance_id: string | null;
  /** Cadence blocks only: first day the issued block may be drawn (period start). */
  valid_from?: ISO8601String;
  /** Cadence blocks only: last day the issued block may be drawn (inclusive). */
  expiration_date?: ISO8601String;
  /** Cadence blocks only: cadence periods the block's hours stay usable after its own. */
  rollover_periods?: number;
  /** The Hourly line carrying the block config; also `client_contract_line_id`. */
  contract_line_id: string;
  /** Catalog service the invoice line is sold as (config.sold_as_service_id). */
  serviceId: string;
  serviceName: string;
  /** Block size in minutes (quantity is this in hours). */
  block_minutes: number;
  /** Block price in minor units of `currency_code`. */
  block_price: number;
  /** contracts.currency_code, passed explicitly to the hour block. */
  currency_code: string;
  /** Null = never expires. */
  expiry_months: number | null;
  /** Covered services for the block's scope rows. */
  scope_service_ids: string[];
  quantity: number;
  rate: number;
  total: number;
  billingTiming: 'advance';
}

export interface ILicenseCharge extends IBillingCharge, TenantEntity {
  serviceId: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  type: 'license';
  period_start?: ISO8601String;
  period_end?: ISO8601String;
}

export interface IProjectMilestoneCharge extends IBillingCharge, TenantEntity {
  type: 'project_milestone';
  project_id: string;
  schedule_entry_id: string;
}

export interface IProjectDepositCharge extends IBillingCharge, TenantEntity {
  type: 'project_deposit';
  project_id: string;
  schedule_entry_id: string;
}

/**
 * Interface for service prices in multiple currencies.
 * Each service can have multiple prices, one per currency.
 */
export interface IServicePrice extends TenantEntity {
  price_id: string;
  service_id: string;
  currency_code: string; // ISO 4217 code (e.g., 'USD', 'EUR', 'GBP')
  rate: number; // Amount in minor units (cents)
  /** Calendar date (`YYYY-MM-DD`) the price takes effect; the epoch when untagged. */
  effective_date?: string | null;
  /** Explicit primary order within the price's window; 0 is the primary price. */
  display_order?: number;
  /** The price book this row belongs to; null for a one-off catalog price change. */
  price_book_id?: string | null;
  /** A dated stop marker; prior effective prices remain available to started periods. */
  is_retired?: boolean;
  /** The user who wrote the row, when known. */
  created_by?: string | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export interface IService extends TenantEntity {
  service_id: string;
  service_name: string;
  custom_service_type_id: string;   // FK to service_types (now required)
  billing_method: 'fixed' | 'hourly' | 'usage'; // Billing method specific to this service instance (Now required)
  default_rate: number | null; // Convenience field: primary rate (typically first/USD price). Null: the item has no catalog price yet.
  category_id: string | null;
  unit_of_measure: string;
  unit_code?: string | null;
  item_kind?: 'service' | 'product'; // Catalog kind (Products are a filtered subset)
  is_active?: boolean;
  sku?: string | null;
  barcode?: string | null;
  cost?: number | null; // cents
  cost_currency?: string | null; // ISO 4217 currency code
  vendor?: string | null;
  manufacturer?: string | null;
  product_category?: string | null;
  is_license?: boolean;
  license_term?: 'monthly' | 'annual' | 'perpetual' | string | null;
  license_billing_cadence?: 'monthly' | 'annual' | string | null;
  tax_rate_id?: string | null; // Added: FK to tax_rates table
  description?: string | null; // Added: Description field from the database
  service_type_name?: string; // Added: Name of the service type (from custom)
  // Multi-currency pricing
  prices?: IServicePrice[]; // Current price per currency (latest effective on/before today)
  /** Future-dated prices scheduled to take effect later; not yet the billed price. */
  scheduled_prices?: IServicePrice[];
}

// New interface for standard service types (cross-tenant)
export interface IStandardServiceType {
  id: string;
  name: string;
  display_order: number;
  created_at: ISO8601String;
  updated_at: ISO8601String;
}

// New interface for tenant-specific service types
export interface IServiceType extends TenantEntity {
  id: string;
  name: string;
  is_active: boolean;
  description?: string | null;
  order_number: number;
  standard_service_type_id?: string | null;
  created_at: ISO8601String;
  updated_at: ISO8601String;
}

export interface IContractLine extends TenantEntity {
  contract_line_id?: string;
  contract_line_name: string;
  description?: string | null;
  /** Verbatim invoice line text for fixed-fee charges; falls back to the line name when null. */
  invoice_line_description?: string | null;
  /** Muted second line under a Fixed bundle's title on invoices; null = none. */
  invoice_line_subtitle?: string | null;
  billing_frequency: string;
  contract_id?: string | null;
  service_category?: string;
  contract_line_type: 'Fixed' | 'Hourly' | 'Usage';
  billing_timing?: 'arrears' | 'advance';
  cadence_owner?: CadenceOwner;
  custom_rate?: number | null;
  display_order?: number;
  enable_proration?: boolean;
  location_id?: string | null;
  is_custom?: boolean; // Whether this is a custom contract line (not from preset)
  is_active?: boolean;
  /** Authored line start (inclusive); null inherits the contract assignment start. */
  start_date?: ISO8601String | null;
  /** Authored line end (exclusive, half-open); null inherits the contract assignment end. */
  end_date?: ISO8601String | null;
  // Hourly contract line fields (contract-line-level, same for all services)
  hourly_rate?: number | null; // Deprecated: Use service-level hourly_rate instead
  minimum_billable_time?: number | null; // Minimum time to bill for hourly services
  round_up_to_nearest?: number | null; // Round up time entries to nearest X minutes
  // Other contract line-wide fields
  enable_overtime?: boolean | null;
  overtime_rate?: number | null;
  overtime_threshold?: number | null;
  enable_after_hours_rate?: boolean | null;
  after_hours_multiplier?: number | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

/**
 * Interface for contract line presets/templates
 * These are reusable templates that can be copied into contracts
 */
export interface IContractLinePreset extends TenantEntity {
  preset_id: string;
  preset_name: string;
  billing_frequency: string;
  service_category?: string;
  contract_line_type: 'Fixed' | 'Hourly' | 'Usage';
  billing_timing?: 'arrears' | 'advance';
  cadence_owner?: CadenceOwner;
  // Hourly-specific fields
  hourly_rate?: number | null;
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
  enable_overtime?: boolean | null;
  overtime_rate?: number | null;
  overtime_threshold?: number | null;
  enable_after_hours_rate?: boolean | null;
  after_hours_multiplier?: number | null;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

/**
 * Legacy plan-level fixed configuration shape.
 * Kept temporarily for compatibility while contract_lines stores the canonical values.
 */
export interface IContractLineFixedConfig extends TenantEntity {
  contract_line_id: string;
  base_rate?: number | null;
  enable_proration?: boolean;
  billing_cycle_alignment?: 'start' | 'end' | 'prorated';
  tenant?: string;
  created_at?: Date;
  updated_at?: Date;
}

export interface IContractLineService extends TenantEntity {
  contract_line_id: string;
  service_id: string;
  quantity?: number;
  custom_rate?: number | null;
}

/**
 * Interface for contract line preset services
 * Stores services associated with contract line presets
 */
export interface IContractLinePresetService extends TenantEntity {
  preset_id: string;
  service_id: string;
  quantity?: number;
  /**
   * Hourly/Usage: the service rate. Fixed 'unit' services: the optional default
   * unit rate in minor units (null follows the catalog in the contract currency).
   */
  custom_rate?: number | null;
  /** Fixed services only. Absent/null/'bundle' = quantity allocates a share of the line total. */
  pricing_basis?: FixedPricingBasis | null;
  unit_of_measure?: string;
  unit_code?: string | null;
  // Bucket overlay fields - recommended bucket configuration
  bucket_total_minutes?: number;
  bucket_overage_rate?: number;
  bucket_allow_rollover?: boolean;
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

/**
 * Interface for contract line preset fixed config
 * Stores fixed fee configuration for contract line presets
 */
export interface IContractLinePresetFixedConfig extends TenantEntity {
  preset_id: string;
  base_rate?: number | null;
  enable_proration: boolean;
  billing_cycle_alignment: 'start' | 'end' | 'prorated';
  created_at?: ISO8601String;
  updated_at?: ISO8601String;
}

export interface IBucketContractLine extends TenantEntity {
  bucket_contract_line_id: string;
  contract_line_id: string;
  total_hours: number;
  billing_period: string;
  overage_rate: number;
}

export interface IBucketUsage extends TenantEntity {
  usage_id: string;
  contract_line_id?: string;
  client_id: string;
  period_start: ISO8601String;
  period_end: ISO8601String;
  minutes_used: number;
  overage_minutes: number;
  service_catalog_id: string;
  rolled_over_minutes: number;
}

export interface PaymentMethod extends TenantEntity {
  payment_method_id: string;
  client_id: string;
  /** The billing profile this saved method belongs to (never shared across profiles). */
  billing_profile_id: string;
  type: 'credit_card' | 'bank_account';
  last4: string;
  exp_month?: string;
  exp_year?: string;
  is_default: boolean;
  is_deleted: boolean;
  created_at: string;
  updated_at: string;
}

export interface IBucketCharge extends IBillingCharge, TenantEntity {
  type: 'bucket';
  hoursUsed: number;
  overageHours: number;
  overageRate: number;
  /** Null when the pool is dormant — the pool identity lives on config_id. */
  service_catalog_id: string | null;
  isUsageBucket?: boolean;
  unitOfMeasure?: string | null;
  unitsUsed?: number;
  includedUnits?: number;
  overageUnits?: number;
}

export interface IProductCharge extends IBillingCharge, TenantEntity {
  type: 'product';
  serviceId: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  material_source_type?: 'ticket' | 'project';
  material_source_id?: string;
  material_source_updated_at?: string;
}

/**
 * Zero-dollar informational line describing prepaid-hour-block consumption on
 * an invoice. `total` is always 0 — the hours were prepaid; the line exists so
 * covered time is marked invoiced and the client sees what their block paid
 * for. `coveredEntryIds` lets invoiceService mark fully-covered entries
 * invoiced and link invoice_time_entries rows.
 */
export interface IHourBlockCharge extends IBillingCharge, TenantEntity {
  type: 'hour_block';
  block_id: string;
  serviceId: string;
  serviceName: string;
  /** Hours consumed from this block within the invoice window. */
  hoursUsed: number;
  /** Hours remaining on the block after the window. */
  hoursRemaining: number;
  /** Time-entry ids whose billable duration is fully covered by this block. */
  coveredEntryIds: string[];
  rate: 0;
  total: 0;
}

export interface ILicenseCharge extends IBillingCharge, TenantEntity {
  type: 'license';
  serviceId: string;
  serviceName: string;
  quantity: number;
  rate: number;
  total: number;
  period_start?: ISO8601String;
  period_end?: ISO8601String;
}

export type BillingCycleType = 'weekly' | 'bi-weekly' | 'monthly' | 'quarterly' | 'semi-annually' | 'annually';

export type TransactionType =
  | 'credit_application'
  | 'credit_issuance'
  | 'credit_adjustment'
  | 'credit_expiration'
  | 'credit_transfer'
  | 'credit_issuance_from_negative_invoice'
  | 'payment'
  | 'partial_payment'
  | 'prepayment'
  | 'payment_reversal'
  | 'payment_failed'
  | 'invoice_generated'
  | 'invoice_adjustment'
  | 'invoice_cancelled'
  | 'late_fee'
  | 'early_payment_discount'
  | 'refund_full'
  | 'refund_partial'
  | 'refund_reversal'
  | 'service_credit'
  | 'price_adjustment'
  | 'service_adjustment'
  | 'billing_cycle_adjustment'
  | 'currency_adjustment'
  | 'tax_adjustment';

export interface ITransaction extends TenantEntity {
  transaction_id: string;
  client_id: string;
  invoice_id?: string;
  amount: number;
  type: TransactionType;
  status?: 'pending' | 'completed' | 'failed';
  parent_transaction_id?: string;
  description?: string;
  created_at: ISO8601String;
  reference_number?: string;
  metadata?: Record<string, any>;
  balance_after: number;
  expiration_date?: ISO8601String;
  related_transaction_id?: string;
  currency_code: string;
  invoice_number?: string;
  invoice_status?: string;
  invoice_service_period_start?: ISO8601String | null;
  invoice_service_period_end?: ISO8601String | null;
  invoice_date_basis?: 'financial_document_date' | 'canonical_recurring_service_period';
  invoice_context_status?: 'canonical_recurring' | 'financial_document_fallback' | 'missing_source_context';
  source_credit_id?: string;
  source_invoice_id?: string;
  lineage_origin?: 'source_invoice' | 'transferred_credit';
}

export interface ICreditTracking extends TenantEntity {
  credit_id: string;
  tenant: string;
  client_id: string;
  transaction_id: string;
  amount: number;
  remaining_amount: number;
  created_at: ISO8601String;
  expiration_date?: ISO8601String;
  is_expired: boolean;
  updated_at?: ISO8601String;
  currency_code: string;
  transaction_description?: string;
  transaction_type?: TransactionType;
  invoice_id?: string;
  transaction_date?: ISO8601String;
  invoice_number?: string;
  invoice_status?: string;
  invoice_service_period_start?: ISO8601String | null;
  invoice_service_period_end?: ISO8601String | null;
  invoice_date_basis?: 'financial_document_date' | 'canonical_recurring_service_period';
  invoice_context_status?: 'canonical_recurring' | 'financial_document_fallback' | 'missing_source_context';
  source_credit_id?: string;
  source_invoice_id?: string;
  lineage_origin?: 'source_invoice' | 'transferred_credit';
}

export interface ICreditExpirationSettings {
  enable_credit_expiration: boolean;
  credit_expiration_days?: number;
  credit_expiration_notification_days?: number[];
}

export interface ITaxRate extends TenantEntity {
  tax_rate_id: string; // Changed from optional to required to match database schema
  region_code: string; // Replaced region with region_code FK (Now required for a rate)
  tax_percentage: number; // Reverted back to number
  description?: string;
  start_date: string;
  end_date?: string | null;
  // Additional fields from tax.interfaces.ts for compatibility with UI components
  tax_type?: 'VAT' | 'GST' | 'Sales Tax';
  country_code?: string;
  is_reverse_charge_applicable?: boolean;
  is_composite?: boolean;
  is_active?: boolean;
  conditions?: Record<string, any>;
  name?: string;
  /** Safe integer tax cap in rate-currency minor units; null is uncapped, zero is intentional.
   * Applied per rate contribution/per period segment, not to component-based composite totals. */
  cap_amount?: number | null;
  /** Explicit invoice currency, or null for a universal rate. */
  currency_code?: string | null;
}

export interface IClientTaxRate extends TenantEntity {
  client_tax_rate_id?: string;
  client_id: string;
  tax_rate_id: string;
  is_default: boolean; // Added based on Phase 1.1 schema changes
  location_id?: string | null; // Added based on Phase 1.1 schema changes
}

export interface IDefaultBillingSettings extends TenantEntity {
  zero_dollar_invoice_handling: 'normal' | 'finalized';
  suppress_zero_dollar_invoices: boolean;
  enable_credit_expiration: boolean;
  credit_expiration_days: number;
  credit_expiration_notification_days: number[];
  default_notice_period_days?: number;
  default_quote_validity_days?: number;
  default_recurring_cadence_owner?: CadenceOwner;
  recurring_cadence_rollout_state?: 'mixed_enabled';
  recurring_cadence_rollout_message?: string;
  created_at: ISO8601String;
  updated_at: ISO8601String;
}

export interface IClientContractLineSettings extends TenantEntity {
  client_id: string;
  zero_dollar_invoice_handling: 'normal' | 'finalized';
  suppress_zero_dollar_invoices: boolean;
  enable_credit_expiration?: boolean;
  credit_expiration_days?: number;
  credit_expiration_notification_days?: number[];
  default_recurring_cadence_owner?: CadenceOwner;
  recurring_cadence_rollout_state?: 'mixed_enabled';
  recurring_cadence_rollout_message?: string;
  created_at: ISO8601String;
  updated_at: ISO8601String;
}
