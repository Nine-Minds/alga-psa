/**
 * Contract Lines API Schemas
 * Comprehensive validation schemas for contract line-related API endpoints
 */

import { z } from 'zod';
import { 
  uuidSchema, 
  createListQuerySchema, 
  createUpdateSchema,
  baseFilterSchema,
  booleanTransform,
  dateSchema,
  isoDateSchema,
  numberTransform,
  bulkDeleteSchema,
  bulkUpdateSchema
} from './common';
import { partialWithoutDefaults } from '@alga-psa/validation/lib/partialWithoutDefaults';

// ============================================================================
// ENUMS AND CONSTANTS
// ============================================================================

export const planTypeSchema = z.enum(['Fixed', 'Hourly', 'Usage']);
export const billingFrequencySchema = z.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']);
export const configurationTypeSchema = z.enum(['Fixed', 'Hourly', 'Usage', 'Bucket']);
export const billingCycleAlignmentSchema = z.enum(['start', 'end', 'prorated']);
export const cadenceOwnerSchema = z.enum(['client', 'contract']);
export const billingMethodSchema = z.enum(['fixed', 'hourly', 'usage']);
export const contractStatusSchema = z.enum(['active', 'draft', 'terminated', 'expired', 'published', 'archived']);

// ============================================================================
// CORE CONTRACT LINE SCHEMAS
// ============================================================================

// Prepaid Block config overlay for Hourly lines (contract_line_prepaid_blocks).
// block_price is in minor units of the contract's currency, or null to follow the catalog:
// each block is then priced at issuance as block hours x the sold-as service's hourly
// catalog price on that date.
// issue_mode 'cadence' bills one block per service period, in advance; rollover_periods (0..12)
// is how many further periods unused hours stay valid and applies to cadence only. The
// consumption triggers and expiry_months cannot be combined with cadence.
export const prepaidBlockConfigSchema = z.object({
  issue_mode: z.enum(['consumption', 'cadence']).optional(),
  rollover_periods: z.number().int().min(0).max(12).optional(),
  block_minutes: z.number().int().min(1),
  block_price: z.number().int().min(0).nullable(),
  sold_as_service_id: uuidSchema.nullable().optional(),
  expiry_months: z.number().int().min(1).max(120).nullable().optional(),
  trigger_on_exhaustion: z.boolean().optional(),
  trigger_threshold_percent: z.number().int().min(1).max(99).nullable().optional(),
  trigger_on_expiry: z.boolean().optional(),
  trigger_on_renewal: z.boolean().optional(),
  replenishment_tier: z.enum(['draft', 'auto_issue']).optional(),
}).superRefine((block, ctx) => {
  if (block.issue_mode === 'cadence') {
    const conflicting = block.trigger_on_exhaustion === true
      || block.trigger_on_expiry === true
      || block.trigger_on_renewal === true
      || block.trigger_threshold_percent != null
      || block.expiry_months != null;
    if (conflicting) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Blocks issued every billing period cannot use the exhaustion, threshold, expiry or renewal triggers or expiry_months; use rollover_periods',
        path: ['issue_mode'],
      });
    }
  } else if ((block.rollover_periods ?? 0) !== 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'rollover_periods applies only when issue_mode is cadence',
      path: ['rollover_periods'],
    });
  }
});

export const LINE_BILLING_PROFILE_DESCRIPTION =
  "Billing profile the line's charges are invoiced on. Must be an active profile of the client that owns the contract. Without one (null) the line follows the contract's billing profile, and after that the client's default profile.";

const lineBillingProfileField = uuidSchema.nullable().optional();

// Base contract line schema (without refinements)
const baseContractLineSchema = z.object({
  contract_line_name: z.string().min(1, 'Plan name is required').max(255),
  billing_frequency: billingFrequencySchema,
  is_custom: z.boolean().optional().default(false),
  service_category: z.string().optional(),
  contract_line_type: planTypeSchema,
  cadence_owner: cadenceOwnerSchema.optional(),
  // Advance is only valid for Fixed lines; the service rejects it for Hourly/Usage with a 400
  // (ContractLineTimingNotAllowedError). Without this key zod would silently drop the field.
  billing_timing: z.enum(['arrears', 'advance']).optional(),

  // Invoice text for a Fixed bundle row: title (blank = line name) and a muted subtitle.
  invoice_line_description: z.string().max(500).nullable().optional(),
  invoice_line_subtitle: z.string().max(500).nullable().optional(),
  
  // hourly_rate is per-service; the minimum and rounding are contract-line-level.
  // 0 means "no minimum" / "no rounding", which is what the contract UI allows.
  // Both are whole minutes: the columns are integers, so a fraction is refused
  // here rather than failing the write.
  hourly_rate: z.number().min(0).optional(),
  minimum_billable_time: z
    .number()
    .int('Minimum billable time must be a whole number of minutes')
    .min(0, 'Minimum billable time cannot be negative')
    .optional(),
  round_up_to_nearest: z
    .number()
    .int('Round up to nearest must be a whole number of minutes')
    .min(0, 'Round up to nearest cannot be negative')
    .optional(),
  
  // Plan-wide overtime and after-hours settings
  enable_overtime: z.boolean().optional(),
  overtime_rate: z.number().min(0).optional(),
  overtime_threshold: z.number().min(0).optional(),
  enable_after_hours_rate: z.boolean().optional(),
  after_hours_multiplier: z.number().min(0).optional(),
  
  // Additional features and settings
  is_active: z.boolean().optional().default(true),
  features: z.array(z.string()).optional(),
  location_id: uuidSchema.optional().nullable(),
  billing_profile_id: lineBillingProfileField,

  // Optional Prepaid Block overlay (Hourly lines only). On update: object = upsert, null = remove.
  prepaid_block: prepaidBlockConfigSchema.nullable().optional()
});

// Create contract line schema.
//
// Deliberately no `contract_id`: this route only authors a line that belongs to
// no contract, so it has no owning client and no billing cycle a requested
// billing_frequency could diverge from. The client-cadence frequency rule runs
// where a line reaches a client-owned contract instead — the copy, template and
// assignment routes, and the attach check for an ownerless line.
export const createContractLineSchema = baseContractLineSchema.refine(data => {
  // Validation: If overtime is enabled, rate and threshold must be provided
  if (data.enable_overtime && (!data.overtime_rate || !data.overtime_threshold)) {
    return false;
  }
  // Validation: If after hours is enabled, multiplier must be provided
  if (data.enable_after_hours_rate && !data.after_hours_multiplier) {
    return false;
  }
  return true;
}, {
  message: "When overtime or after-hours features are enabled, all related fields must be provided"
});

// Update contract line schema
export const updateContractLineSchema = createUpdateSchema(baseContractLineSchema);

// Contract Line response schema
export const contractLineResponseSchema = z.object({
  contract_line_id: uuidSchema,
  contract_line_name: z.string(),
  billing_frequency: billingFrequencySchema,
  is_custom: z.boolean(),
  service_category: z.string().nullable(),
  contract_line_type: planTypeSchema,
  cadence_owner: cadenceOwnerSchema,
  invoice_line_description: z.string().nullable().optional(),
  invoice_line_subtitle: z.string().nullable().optional(),
  hourly_rate: z.number().nullable(),
  minimum_billable_time: z.number().nullable(),
  round_up_to_nearest: z.number().nullable(),
  enable_overtime: z.boolean().nullable(),
  overtime_rate: z.number().nullable(),
  overtime_threshold: z.number().nullable(),
  enable_after_hours_rate: z.boolean().nullable(),
  after_hours_multiplier: z.number().nullable(),
  is_active: z.boolean().optional(),
  features: z.array(z.string()).optional(),
  billing_profile_id: lineBillingProfileField,
  prepaid_block: prepaidBlockConfigSchema.nullable().optional(),
  display_kind: z.enum(['Fixed', 'Hourly', 'Usage', 'PrepaidBlock']).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Additional computed fields
  total_services: z.number().optional()
});

// ============================================================================
// CONTRACT LINE CONFIGURATION SCHEMAS
// ============================================================================

// Fixed plan configuration
export const createFixedPlanConfigSchema = z.object({
  base_rate: z.number().min(0).optional(),
  enable_proration: z.boolean().default(false),
  billing_cycle_alignment: billingCycleAlignmentSchema.optional()
});

export const updateFixedPlanConfigSchema = createUpdateSchema(createFixedPlanConfigSchema);

export const fixedPlanConfigResponseSchema = z.object({
  contract_line_id: uuidSchema,
  base_rate: z.number().nullable(),
  enable_proration: z.boolean(),
  billing_cycle_alignment: billingCycleAlignmentSchema,
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// Combined fixed plan configuration (plan-level + service-level)
export const combinedFixedPlanConfigResponseSchema = z.object({
  base_rate: z.number().nullable(),
  enable_proration: z.boolean(),
  billing_cycle_alignment: billingCycleAlignmentSchema,
  config_id: uuidSchema.optional()
});

// ============================================================================
// SERVICE CONFIGURATION SCHEMAS
// ============================================================================

export const pricingBasisSchema = z.enum(['bundle', 'unit']);

// What a stored fixed-member base_rate means (see shared/billingClients/fixedMemberRate.ts).
export const fixedBaseRateBasisSchema = z.enum(['per_unit', 'share']);

// Base service configuration
export const planServiceConfigurationSchema = z.object({
  config_id: uuidSchema,
  contract_line_id: uuidSchema,
  service_id: uuidSchema,
  configuration_type: configurationTypeSchema,
  custom_rate: z.number().min(0).optional(),
  quantity: z.number().min(0).optional(),
  instance_name: z.string().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// Fixed service configuration
export const planServiceFixedConfigSchema = z.object({
  config_id: uuidSchema,
  base_rate: z.number().min(0).optional(),
  base_rate_basis: fixedBaseRateBasisSchema.nullable().optional(),
  pricing_basis: pricingBasisSchema.nullable().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// 'unit': quantity x base_rate (the unit rate, in cents) is billed every
// period; a null/absent base_rate follows the catalog price in the contract
// currency. 'bundle' (default): the line total is authoritative and the
// quantity only allocates a share of it. The basis is chosen when the service
// is added and cannot be changed by an update.
//
// base_rate_basis states what a stored base_rate means for a bundle member:
// 'per_unit' (rate x quantity; the default when absent, the API's documented
// unit-rate sense) or 'share' (the member's slice of the line total, quantity
// ignored). Per-unit services are always per_unit.
export const createPlanServiceFixedConfigSchema = z.object({
  base_rate: z.number().min(0).nullable().optional(),
  base_rate_basis: fixedBaseRateBasisSchema.optional(),
  pricing_basis: pricingBasisSchema.optional()
});

// Hourly service configuration
export const planServiceHourlyConfigSchema = z.object({
  config_id: uuidSchema,
  hourly_rate: z.number().min(0),
  minimum_billable_time: z.number().min(0),
  round_up_to_nearest: z.number().min(1),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

export const createPlanServiceHourlyConfigSchema = z.object({
  hourly_rate: z.number().min(0),
  minimum_billable_time: z.number().min(0).default(0),
  round_up_to_nearest: z.number().min(1).default(15)
});

// Usage service configuration
export const planServiceUsageConfigSchema = z.object({
  config_id: uuidSchema,
  unit_of_measure: z.string().min(1),
  enable_tiered_pricing: z.boolean(),
  minimum_usage: z.number().min(0).optional(),
  base_rate: z.number().min(0).optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

export const createPlanServiceUsageConfigSchema = z.object({
  unit_of_measure: z.string().min(1),
  enable_tiered_pricing: z.boolean().default(false),
  minimum_usage: z.number().min(0).optional(),
  base_rate: z.number().min(0).optional()
});

// Bucket service configuration
export const planServiceBucketConfigSchema = z.object({
  config_id: uuidSchema,
  total_minutes: z.number().min(1),
  billing_period: z.string().min(1),
  overage_rate: z.number().min(0),
  allow_rollover: z.boolean(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

export const createPlanServiceBucketConfigSchema = z.object({
  total_minutes: z.number().min(1),
  billing_period: billingFrequencySchema.default('monthly'),
  overage_rate: z.number().min(0),
  allow_rollover: z.boolean().default(false)
});

// Rate tier schema for tiered pricing
export const rateTierSchema = z.object({
  tier_id: uuidSchema,
  config_id: uuidSchema,
  min_quantity: z.number().min(0),
  max_quantity: z.number().min(0).optional(),
  rate: z.number().min(0),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

export const createRateTierSchema = z.object({
  min_quantity: z.number().min(0),
  max_quantity: z.number().min(0).optional(),
  rate: z.number().min(0)
}).refine(data => {
  if (data.max_quantity && data.max_quantity <= data.min_quantity) {
    return false;
  }
  return true;
}, {
  message: "Max quantity must be greater than min quantity"
});

// User type rate schema
export const userTypeRateSchema = z.object({
  rate_id: uuidSchema,
  config_id: uuidSchema,
  user_type: z.string().min(1),
  rate: z.number().min(0),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

export const createUserTypeRateSchema = z.object({
  user_type: z.string().min(1),
  rate: z.number().min(0)
});

// ============================================================================
// SERVICE MANAGEMENT SCHEMAS
// ============================================================================

// Add service to plan
export const addServiceToPlanSchema = z.object({
  service_id: uuidSchema,
  // Zero is a legitimate seat count for a per-unit service; bundle services
  // still require at least 1 (checked by the service, which knows the basis).
  quantity: z.number().min(0).optional().default(1),
  custom_rate: z.number().min(0).optional(),
  configuration_type: configurationTypeSchema.optional(),
  type_config: z.union([
    createPlanServiceFixedConfigSchema,
    createPlanServiceHourlyConfigSchema,
    createPlanServiceUsageConfigSchema,
    createPlanServiceBucketConfigSchema
  ]).optional()
});

// Calendar date, YYYY-MM-DD, that actually exists
const dateOnlyStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date in YYYY-MM-DD format').refine((value) => {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}, 'Not a valid calendar date');

// Update service in plan
export const updatePlanServiceSchema = z.object({
  quantity: z.number().min(0).optional(),
  custom_rate: z.number().min(0).optional(),
  type_config: z.union([
    partialWithoutDefaults(createPlanServiceFixedConfigSchema),
    partialWithoutDefaults(createPlanServiceHourlyConfigSchema),
    partialWithoutDefaults(createPlanServiceUsageConfigSchema),
    partialWithoutDefaults(createPlanServiceBucketConfigSchema)
  ]).and(
    // The partial branches above strip unknown keys and the hourly/usage/bucket
    // partials accept an empty object, so an invalid base_rate_basis would be
    // silently dropped. Validate it explicitly whenever it is present (default
    // strip: the right side contributes no keys other than base_rate_basis).
    z.object({ base_rate_basis: fixedBaseRateBasisSchema.optional() })
  ).optional(),
  rate_tiers: z.array(createRateTierSchema).optional(),
  user_type_rates: z.array(createUserTypeRateSchema).optional(),
  // Dated mid-period quantity true-up (quantity only; see docs/api/contract-line-mid-period-true-ups.md)
  allow_mid_period: z.boolean().optional(),
  mid_period_effective_date: dateOnlyStringSchema.optional(),
  effective_period_start: dateOnlyStringSchema.optional(),
  expected_version: z.number().int().min(1).optional(),
  idempotency_key: z.string().min(1).max(255).optional()
}).superRefine((value, ctx) => {
  if (!value.allow_mid_period) return;
  if (value.quantity === undefined) {
    ctx.addIssue({ code: 'custom', path: ['quantity'], message: 'quantity is required when allow_mid_period is true' });
  }
  if (value.mid_period_effective_date === undefined) {
    ctx.addIssue({ code: 'custom', path: ['mid_period_effective_date'], message: 'mid_period_effective_date is required when allow_mid_period is true' });
  }
  const priceFields: Array<[string, boolean]> = [
    ['custom_rate', value.custom_rate !== undefined],
    ['type_config', value.type_config !== undefined && Object.values(value.type_config as Record<string, unknown>).some((v) => v !== undefined)],
    ['rate_tiers', value.rate_tiers !== undefined],
    ['user_type_rates', value.user_type_rates !== undefined],
  ];
  for (const [field, present] of priceFields) {
    if (present) {
      ctx.addIssue({ code: 'custom', path: [field], message: `Mid-period changes accept quantity only; remove ${field}` });
    }
  }
});

// Service with configuration response
export const planServiceWithConfigResponseSchema = z.object({
  service: z.object({
    service_id: uuidSchema,
    service_name: z.string(),
    default_rate: z.number(),
    unit_of_measure: z.string(),
    billing_method: billingMethodSchema,
    service_type_name: z.string().optional(),
    item_kind: z.enum(['service', 'product']).optional(),
    is_license: z.boolean().optional()
  }),
  configuration: planServiceConfigurationSchema,
  type_config: z.union([
    planServiceFixedConfigSchema,
    planServiceHourlyConfigSchema,
    planServiceUsageConfigSchema,
    planServiceBucketConfigSchema
  ]).nullable(),
  rate_tiers: z.array(rateTierSchema).optional(),
  user_type_rates: z.array(userTypeRateSchema).optional()
});

// ============================================================================
// CONTRACT MANAGEMENT SCHEMAS
// ============================================================================

// Contract
// `client_id` is the owning client per the public v1 contract; `owner_client_id`
// remains accepted as an internal alias. At least one must be supplied. A contract
// without a client assignment (client_contracts row) is invisible in the product UI,
// so create REQUIRES the client and writes the assignment in the same transaction
// (there is deliberately no unassigned-contract create path). The create/update shape
// is strict so unsupported fields are rejected, not silently stripped (which would
// hide caller data loss).

// Dates on the assignment accept a full ISO datetime or a plain YYYY-MM-DD, like the UI.
const contractDateInputSchema = z.union([z.string().datetime(), isoDateSchema]);

// Terms the UI wizard stores on the client assignment (client_contracts row).
const clientContractAssignmentTermsShape = {
  billing_profile_id: uuidSchema.nullable().optional(),
  renewal_mode: z.enum(['none', 'manual', 'auto']).optional(),
  notice_period_days: z.number().int().min(0).optional(),
  renewal_term_months: z.number().int().min(1).optional(),
  use_tenant_renewal_defaults: z.boolean().optional(),
  renewal_due_date_action_policy: z.enum(['queue_only', 'create_ticket']).nullable().optional(),
  renewal_ticket_board_id: uuidSchema.nullable().optional(),
  renewal_ticket_status_id: uuidSchema.nullable().optional(),
  renewal_ticket_priority: z.string().nullable().optional(),
  renewal_ticket_assignee_id: uuidSchema.nullable().optional(),
  po_required: z.boolean().optional(),
  po_number: z.string().max(255).nullable().optional(),
  po_amount: z.number().min(0).nullable().optional(),
};

// Associate contract line to contract
/**
 * How to copy a template line whose billing frequency differs from the billing
 * cycle of the client that owns the destination contract. A client-cadence line
 * bills once per CLIENT period at its full rate, so the copy is never silently
 * normalized: `contract-cadence` keeps the authored frequency and moves the line
 * onto the contract's own schedule, `client-period` bills that rate every client
 * period. Omitting it on a divergent copy is a 400 describing both options.
 */
export const divergentFrequencyResolutionSchema = z.enum(['contract-cadence', 'client-period']);

export const addContractLineSchema = z.object({
  contract_line_id: uuidSchema,
  custom_rate: z.number().min(0).optional(),
  display_order: z.number().min(0).optional(),
  divergent_frequency_resolution: divergentFrequencyResolutionSchema.optional(),
  billing_profile_id: lineBillingProfileField
});

const contractCreateShape = {
  client_id: uuidSchema.optional(),
  contract_name: z.string().min(1, 'Contract name is required').max(255),
  contract_description: z.string().optional(),
  owner_client_id: uuidSchema.optional(),
  billing_frequency: billingFrequencySchema,
  start_date: contractDateInputSchema,
  end_date: contractDateInputSchema.nullable().optional(),
  status: contractStatusSchema.optional(),
  is_active: z.boolean().optional().default(true),
  ...clientContractAssignmentTermsShape,
  // Contract lines attached in the same transaction as the header and assignment, using the
  // same operation as POST /contracts/{id}/contract-lines. Any invalid line rolls back everything.
  lines: z.array(addContractLineSchema).max(100).optional(),
};

const contractCreateObject = z.object(contractCreateShape).strict();

// `createUpdateSchema` needs a `ZodObject`, so the ownership check lives on a
// refinement of the object rather than replacing it.
export const createContractSchema = contractCreateObject.superRefine((data, ctx) => {
  if (!data.client_id && !data.owner_client_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'client_id is required',
      path: ['client_id'],
    });
  }
});

// Header-only update. Ownership (client_id / owner_client_id) is not editable, matching the
// UI; assignment terms are managed through /contracts/{contractId}/assignments.
export const updateContractSchema = z.object({
  contract_name: z.string().min(1).max(255).optional(),
  contract_description: z.string().nullable().optional(),
  billing_frequency: billingFrequencySchema.optional(),
  status: contractStatusSchema.optional(),
  is_active: z.boolean().optional(),
}).strict();

// Assignment (client_contracts row) management
export const createContractAssignmentSchema = z.object({
  // Defaults to the contract's owning client; must equal it when supplied.
  client_id: uuidSchema.optional(),
  start_date: contractDateInputSchema,
  end_date: contractDateInputSchema.nullable().optional(),
  // Defaults to whether the contract header itself is live (active and not draft).
  is_active: z.boolean().optional(),
  ...clientContractAssignmentTermsShape,
}).strict();

export const updateContractAssignmentSchema = z.object({
  start_date: contractDateInputSchema.optional(),
  end_date: contractDateInputSchema.nullable().optional(),
  // `true` promotes a draft assignment AND its contract header (same as the UI "Set to Active").
  is_active: z.boolean().optional(),
  ...clientContractAssignmentTermsShape,
}).strict();

export const CONTRACT_START_DATE_DESCRIPTION =
  "Earliest start_date across the contract's client assignments (client_contracts); MIN ignores assignments with a null start_date. Falls back to the contract's own stored start_date only when the contract has no assignments.";
export const CONTRACT_END_DATE_DESCRIPTION =
  "Latest end_date across the contract's client assignments (client_contracts); MAX ignores assignments with a null (open-ended) end_date. Falls back to the contract's own stored end_date only when the contract has no assignments.";

export const contractBillingTraceQuerySchema = z.object({
  client_contract_id: uuidSchema.optional()
    .describe('Assignment to trace. Default: the assignment of the client that owns the contract.'),
  as_of: isoDateSchema.optional().describe('YYYY-MM-DD, default today. Invoice date used in the due date example.'),
}).strict();

const billingTraceProfileRefSchema = z.object({
  billing_profile_id: uuidSchema,
  name: z.string(),
  is_active: z.boolean(),
  is_default: z.boolean(),
});
const billingTraceSourceSchema = z.enum(['contract_line', 'contract', 'work_item', 'client_default']);
const billingTraceInvoiceReasonSchema = z.enum(['same_profile', 'own_invoice', 'not_billed_separately'])
  .describe('own_invoice: the profile bills separately. not_billed_separately: the charges are attributed to the profile but land on the default profile\'s invoice.');
const billingTraceProfileSchema = billingTraceProfileRefSchema.extend({
  source: billingTraceSourceSchema,
  line_count: z.number().int(),
  invoice_profile: billingTraceProfileRefSchema,
  invoice_reason: billingTraceInvoiceReasonSchema,
  terms: z.object({
    value: z.string(),
    name: z.string().optional(),
    source: z.enum(['profile', 'client', 'tenant', 'default']),
    days: z.number().int().nullable(),
    due_date_example: z.object({ invoice_date: z.string(), due_date: z.string() }),
  }).describe('Payment terms of the invoice profile.'),
  fields: z.array(z.record(z.string(), z.unknown()))
    .describe('Bill-to, tax, delivery, template, PO number, currency and cadence of that invoice, each with key, value and source.'),
});

export const contractBillingTraceResponseSchema = z.object({
  contract_id: uuidSchema,
  as_of: z.string(),
  lines: z.array(z.object({
    contract_line_id: uuidSchema,
    contract_line_name: z.string().nullable(),
    billing_profile: billingTraceProfileRefSchema.describe('Profile the line\'s charges are attributed to.'),
    source: billingTraceSourceSchema.describe('Where that profile comes from: the line, its contract, or the client\'s default.'),
    invoice_profile: billingTraceProfileRefSchema.describe('Profile whose invoice carries the charges.'),
    invoice_reason: billingTraceInvoiceReasonSchema,
  })).describe('Active lines of the contract, in display order.'),
  profiles: z.array(billingTraceProfileSchema).describe('The same result grouped by profile, most lines first.'),
  work_item_profiles: z.array(billingTraceProfileSchema)
    .describe('Profiles the client\'s tickets and projects carry, which hourly time on lines without a line or contract profile can follow instead.'),
  warnings: z.array(z.object({ code: z.string() }).loose()),
});

export const contractResponseSchema = z.object({
  contract_id: uuidSchema,
  contract_name: z.string(),
  contract_description: z.string().nullable(),
  owner_client_id: uuidSchema,
  client_id: uuidSchema.nullable().optional(),
  owner_client_name: z.string().nullable().optional(),
  billing_frequency: billingFrequencySchema,
  status: contractStatusSchema,
  is_active: z.boolean(),
  is_system_managed_default: z.boolean().optional(),
  is_template: z.boolean().optional(),
  start_date: z.string().datetime().nullable().optional().describe(CONTRACT_START_DATE_DESCRIPTION),
  end_date: z.string().datetime().nullable().optional().describe(CONTRACT_END_DATE_DESCRIPTION),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Computed fields
  total_plans: z.number().optional(),
  clients_using_contract: z.number().optional()
});

// Contract line mapping response
export const contractLineMappingResponseSchema = z.object({
  contract_id: uuidSchema,
  contract_line_id: uuidSchema,
  display_order: z.number().optional(),
  custom_rate: z.number().optional(),
  created_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Plan details
  contract_line_name: z.string().optional(),
  billing_frequency: billingFrequencySchema.optional(),
  is_custom: z.boolean().optional(),
  contract_line_type: planTypeSchema.optional()
});

// Update contract line relationship
export const updateContractAssociationSchema = z.object({
  custom_rate: z.number().min(0).optional(),
  display_order: z.number().min(0).optional()
});

// ============================================================================
// COMPANY CONTRACT LINE ASSIGNMENT SCHEMAS
// ============================================================================

// Client contract line assignment
export const createClientContractLineSchema = z.object({
  client_id: uuidSchema,
  contract_line_id: uuidSchema,
  service_category: z.string().optional(),
  start_date: z.string().datetime(),
  end_date: z.string().datetime().optional(),
  is_active: z.boolean().optional().default(true),
  custom_rate: z.number().min(0).optional(),
  client_contract_id: uuidSchema.optional(),
  // The assignment copies a template line onto the client's contract, so it
  // carries the same resolution as every other template/preset copy.
  divergent_frequency_resolution: divergentFrequencyResolutionSchema.optional(),
  billing_profile_id: lineBillingProfileField
});

export const updateClientContractLineSchema = createUpdateSchema(createClientContractLineSchema);

export const clientContractLineResponseSchema = z.object({
  client_contract_line_id: uuidSchema,
  client_id: uuidSchema,
  contract_line_id: uuidSchema,
  template_contract_line_id: uuidSchema.optional(),
  service_category: z.string().nullable(),
  service_category_name: z.string().nullable(),
  start_date: z.string().datetime(),
  end_date: z.string().datetime().nullable(),
  is_active: z.boolean(),
  custom_rate: z.number().nullable(),
  billing_profile_id: lineBillingProfileField,
  client_contract_id: uuidSchema.nullable(),
  template_contract_id: uuidSchema.optional().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Joined data
  contract_line_name: z.string().optional(),
  billing_frequency: billingFrequencySchema.optional(),
  contract_name: z.string().optional(),
  client_name: z.string().optional()
});

// Client plan contract assignment
export const createClientContractSchema = z.object({
  client_id: uuidSchema,
  contract_id: uuidSchema,
  start_date: z.string().datetime(),
  end_date: z.string().datetime().optional(),
  is_active: z.boolean().optional().default(true)
});

export const updateClientContractSchema = createUpdateSchema(createClientContractSchema);

export const clientContractResponseSchema = z.object({
  client_contract_id: uuidSchema,
  client_id: uuidSchema,
  contract_id: uuidSchema,
  start_date: z.string().datetime(),
  end_date: z.string().datetime().nullable(),
  is_active: z.boolean(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Joined data
  contract_name: z.string().optional(),
  client_name: z.string().optional(),
  total_plans: z.number().optional()
});

// ============================================================================
// USAGE TRACKING AND METERING SCHEMAS
// ============================================================================

// Bucket usage tracking
export const bucketUsageResponseSchema = z.object({
  usage_id: uuidSchema,
  contract_line_id: uuidSchema.optional(),
  client_id: uuidSchema,
  period_start: z.string().datetime(),
  period_end: z.string().datetime(),
  minutes_used: z.number(),
  overage_minutes: z.number(),
  service_catalog_id: uuidSchema,
  rolled_over_minutes: z.number(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema,
  
  // Computed fields
  total_minutes_available: z.number().optional(),
  usage_percentage: z.number().optional(),
  overage_cost: z.number().optional()
});

// Usage metrics
export const usageMetricsResponseSchema = z.object({
  period_start: z.string().datetime(),
  period_end: z.string().datetime(),
  // Minutes from time entries logged against the line.
  billable_usage: z.number(),
  usage_by_service: z.record(z.string(), z.number()),
  usage_by_user: z.record(z.string(), z.number()),
  // Minutes burned from the line's own bucket pools.
  bucket_minutes_used: z.number(),
  overage_usage: z.number()
});

/** The window is `[period_start, period_end)`: the last 30 days unless the caller says otherwise. */
export const usageMetricsQuerySchema = z.object({
  period_start: z.string().datetime().optional(),
  period_end: z.string().datetime().optional()
}).transform((query) => {
  const end = query.period_end ? new Date(query.period_end) : new Date();
  const start = query.period_start
    ? new Date(query.period_start)
    : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  return { start, end };
}).refine(({ start, end }) => end > start, {
  message: 'period_end must be after period_start',
  path: ['period_end']
});

// ============================================================================
// SEARCH AND FILTERING SCHEMAS
// ============================================================================

// Contract Line filters
export const contractLineFilterSchema = baseFilterSchema.extend({
  contract_line_name: z.string().optional(),
  contract_line_type: planTypeSchema.optional(),
  billing_frequency: billingFrequencySchema.optional(),
  is_custom: booleanTransform.optional(),
  is_active: booleanTransform.optional(),
  service_category: z.string().optional(),
  has_services: booleanTransform.optional(),
  clients_count_min: numberTransform.optional(),
  clients_count_max: numberTransform.optional(),
  revenue_min: numberTransform.optional(),
  revenue_max: numberTransform.optional()
});

// Contract filters
export const contractFilterSchema = baseFilterSchema.extend({
  contract_name: z.string().optional(),
  is_active: booleanTransform.optional(),
  has_plans: booleanTransform.optional(),
  clients_count_min: numberTransform.optional(),
  clients_count_max: numberTransform.optional()
});

// Client contract line filters
export const clientContractLineFilterSchema = baseFilterSchema.extend({
  client_id: uuidSchema.optional(),
  contract_line_id: uuidSchema.optional(),
  service_category: z.string().optional(),
  is_active: booleanTransform.optional(),
  has_custom_rate: booleanTransform.optional(),
  is_contractd: booleanTransform.optional(),
  start_date_from: dateSchema.optional(),
  start_date_to: dateSchema.optional(),
  end_date_from: dateSchema.optional(),
  end_date_to: dateSchema.optional()
});

// List query schemas
export const contractLineListQuerySchema = createListQuerySchema(contractLineFilterSchema);
export const contractListQuerySchema = createListQuerySchema(contractFilterSchema);
export const clientContractLineListQuerySchema = createListQuerySchema(clientContractLineFilterSchema);

// ============================================================================
// ANALYTICS AND REPORTING SCHEMAS
// ============================================================================

// Plan analytics
export const planAnalyticsResponseSchema = z.object({
  contract_line_id: uuidSchema,
  contract_line_name: z.string(),
  contract_line_type: planTypeSchema,
  total_clients: z.number(),
  active_clients: z.number(),
  revenue: z.object({
    monthly: z.number(),
    quarterly: z.number(),
    yearly: z.number(),
    average_per_client: z.number()
  }),
  usage_stats: z.object({
    total_services: z.number(),
    most_used_services: z.array(z.object({
      service_id: uuidSchema,
      service_name: z.string(),
      usage_count: z.number()
    })),
    average_services_per_client: z.number()
  }),
  growth_metrics: z.object({
    new_clients_this_month: z.number(),
    churn_rate: z.number(),
    revenue_growth_rate: z.number()
  })
});

// Contract analytics
export const contractAnalyticsResponseSchema = z.object({
  contract_id: uuidSchema,
  contract_name: z.string(),
  total_plans: z.number(),
  total_clients: z.number(),
  active_clients: z.number(),
  revenue: z.object({
    monthly: z.number(),
    quarterly: z.number(),
    yearly: z.number(),
    average_per_client: z.number()
  }),
  plan_utilization: z.array(z.object({
    contract_line_id: uuidSchema,
    contract_line_name: z.string(),
    clients_using: z.number(),
    utilization_percentage: z.number()
  }))
});

// Billing overview analytics
export const billingOverviewAnalyticsSchema = z.object({
  total_plans: z.number(),
  total_contracts: z.number(),
  total_assignments: z.number(),
  plans_by_type: z.record(z.string(), z.number()),
  revenue_summary: z.object({
    total_monthly_revenue: z.number(),
    average_revenue_per_plan: z.number(),
    top_revenue_plans: z.array(z.object({
      contract_line_id: uuidSchema,
      contract_line_name: z.string(),
      monthly_revenue: z.number()
    }))
  }),
  usage_trends: z.object({
    most_popular_contract_line_types: z.array(z.object({
      contract_line_type: planTypeSchema,
      count: z.number(),
      percentage: z.number()
    })),
    billing_frequency_distribution: z.record(z.string(), z.number())
  })
});

// ============================================================================
// BULK OPERATIONS SCHEMAS
// ============================================================================

// Bulk plan operations
export const bulkCreateContractLinesSchema = z.object({
  plans: z.array(createContractLineSchema).min(1).max(50)
});

export const bulkUpdateContractLinesSchema = z.object({
  plans: z.array(z.object({
    contract_line_id: uuidSchema,
    data: updateContractLineSchema
  })).min(1).max(50)
});

export const bulkDeleteContractLinesSchema = z.object({
  contract_line_ids: z.array(uuidSchema).min(1).max(50)
});

// Bulk service operations
export const bulkAddServicesToPlanSchema = z.object({
  contract_line_id: uuidSchema,
  services: z.array(addServiceToPlanSchema).min(1).max(20)
});

export const bulkRemoveServicesFromPlanSchema = z.object({
  contract_line_id: uuidSchema,
  service_ids: z.array(uuidSchema).min(1).max(20)
});

// Bulk client assignments
export const bulkAssignPlansToClientSchema = z.object({
  client_id: uuidSchema,
  assignments: z.array(createClientContractLineSchema.omit({ client_id: true })).min(1).max(10)
});

export const bulkUnassignPlansFromClientSchema = z.object({
  client_id: uuidSchema,
  contract_line_ids: z.array(uuidSchema).min(1).max(10)
});

// ============================================================================
// TEMPLATE AND COPYING SCHEMAS
// ============================================================================

// Copy plan
export const copyContractLineSchema = z.object({
  source_contract_line_id: uuidSchema,
  new_contract_line_name: z.string().min(1).max(255),
  copy_services: z.boolean().optional().default(true),
  copy_configurations: z.boolean().optional().default(true),
  // With copy_services: applied to every stored price on the copy (line rate, service
  // rates, tiers, overage, block price, dated prices), percentage first. Prices that
  // follow the catalog, and zero rates, are left as they are.
  modify_rates: z.object({
    percentage_change: z.number().optional(),
    fixed_adjustment: z.number().optional()
  }).optional(),
  // Copying a line whose stored frequency is not the owning client's billing
  // cycle authors that frequency again, so the copy needs an explicit answer:
  // bill it on the contract's own schedule, or per client billing period.
  divergent_frequency_resolution: divergentFrequencyResolutionSchema.optional(),
  billing_profile_id: lineBillingProfileField
});

const hasUniqueServices = (services: Array<{ service_id: string }> | undefined) =>
  !services || new Set(services.map((service) => service.service_id)).size === services.length;

// Line template, stored as a Contract Line Preset. Rates are whole minor units (cents).
export const createPlanTemplateSchema = z.object({
  template_name: z.string().trim().min(1).max(255),
  contract_line_type: planTypeSchema,
  billing_frequency: billingFrequencySchema,
  base_rate: z.number().int().min(0).optional(),
  default_services: z.array(z.object({
    service_id: uuidSchema,
    configuration_type: configurationTypeSchema.optional(),
    default_rate: z.number().int().min(0).optional(),
    quantity: z.number().int().min(1).optional()
  })).optional()
}).superRefine((template, ctx) => {
  if (template.base_rate !== undefined && template.contract_line_type !== 'Fixed') {
    ctx.addIssue({ code: 'custom', path: ['base_rate'], message: 'base_rate is only supported on Fixed templates' });
  }
  if (!hasUniqueServices(template.default_services)) {
    ctx.addIssue({ code: 'custom', path: ['default_services'], message: 'Each service can be listed once' });
  }
  template.default_services?.forEach((service, index) => {
    if (service.configuration_type && service.configuration_type !== template.contract_line_type) {
      ctx.addIssue({
        code: 'custom',
        path: ['default_services', index, 'configuration_type'],
        message: 'configuration_type must equal the contract_line_type of the template'
      });
    }
    if (template.contract_line_type === 'Hourly' && service.default_rate === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['default_services', index, 'default_rate'],
        message: 'default_rate is required on Hourly templates'
      });
    }
  });
});

export const planTemplateResponseSchema = z.object({
  template_id: uuidSchema,
  template_name: z.string(),
  contract_line_type: planTypeSchema,
  billing_frequency: billingFrequencySchema,
  base_rate: z.number().nullable(),
  default_services: z.array(z.object({
    service_id: uuidSchema,
    service_name: z.string(),
    configuration_type: configurationTypeSchema,
    default_rate: z.number().nullable(),
    quantity: z.number().nullable()
  })),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  tenant: uuidSchema
});

// Create plan from template
export const createPlanFromTemplateSchema = z.object({
  // Sourced from the {id} path param on POST /contract-line-templates/{id}/create-contract-line;
  // optional in the body and overridden by the path when present.
  template_id: uuidSchema.optional(),
  // The contract the new line goes on.
  contract_id: uuidSchema,
  // Defaults to the template name.
  contract_line_name: z.string().trim().min(1).max(255).optional(),
  // Applied to the template's base rate and service rates, percentage first.
  modify_rates: z.object({
    percentage_change: z.number().optional(),
    fixed_adjustment: z.number().optional()
  }).optional(),
  override_services: z.array(z.object({
    service_id: uuidSchema,
    custom_rate: z.number().min(0).optional(),
    quantity: z.number().int().min(1).optional()
  })).refine(hasUniqueServices, { message: 'Each service can be listed once' }).optional(),
  divergent_frequency_resolution: divergentFrequencyResolutionSchema.optional(),
  billing_profile_id: lineBillingProfileField
});

// ============================================================================
// ACTIVATION AND DEACTIVATION SCHEMAS
// ============================================================================

// Plan activation/deactivation
export const planActivationSchema = z.object({
  is_active: z.boolean(),
  effective_date: z.string().datetime().optional(),
  reason: z.string().optional(),
  notify_clients: z.boolean().optional().default(false)
});

// Query of DELETE /client-contract-lines/{id}
export const unassignContractLineQuerySchema = z.object({
  discard_unbilled_periods: booleanTransform.optional(),
});

// Client plan activation/deactivation
export const clientPlanActivationSchema = z.object({
  client_contract_line_id: uuidSchema,
  is_active: z.boolean(),
  effective_date: z.string().datetime().optional(),
  end_date: z.string().datetime().optional(),
  reason: z.string().optional(),
  notify_client: z.boolean().optional().default(false)
});

// ============================================================================
// CONTRACT TEMPLATE & TEMPLATE LINE SCHEMAS (CANONICAL)
// ============================================================================

export const contractTemplateListQuerySchema = z.object({
  page: numberTransform.pipe(z.number().int().min(1)).default(1),
  limit: numberTransform.pipe(z.number().int().min(1).max(100)).default(25),
  status: contractStatusSchema.optional(),
  search: z.string().trim().min(1).max(255).optional(),
});

export const updateContractTemplateLineSchema = z
  .object({
    template_line_name: z.string().trim().min(1, 'Template line name is required').max(255).optional(),
    contract_line_name: z.string().trim().min(1, 'Template line name is required').max(255).optional(),
    billing_frequency: billingFrequencySchema.optional(),
    billing_timing: z.enum(['arrears', 'advance']).optional(),
    cadence_owner: cadenceOwnerSchema.optional(),
    custom_rate: z.number().min(0, 'Custom rate cannot be negative').nullable().optional(),
    base_rate: z.number().min(0, 'Base rate cannot be negative').nullable().optional(),
    enable_proration: z.boolean().optional(),
    billing_cycle_alignment: billingCycleAlignmentSchema.optional(),
    invoice_line_description: z.string().max(500).nullable().optional(),
    invoice_line_subtitle: z.string().max(500).nullable().optional(),
    minimum_billable_time: z
      .number()
      .int('Minimum billable time must be a whole number of minutes')
      .min(0, 'Minimum billable time cannot be negative')
      .nullable()
      .optional(),
    round_up_to_nearest: z
      .number()
      .int('Round up to nearest must be a whole number of minutes')
      .min(0, 'Round up to nearest cannot be negative')
      .nullable()
      .optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.template_line_name !== undefined &&
      data.contract_line_name !== undefined &&
      data.template_line_name !== data.contract_line_name
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'template_line_name and contract_line_name must match when both are provided',
        path: ['template_line_name'],
      });
    }
    if (
      data.base_rate !== undefined &&
      data.custom_rate !== undefined &&
      data.base_rate !== data.custom_rate
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'base_rate and custom_rate must match when both are provided',
        path: ['base_rate'],
      });
    }
  });

export const contractTemplateLineResponseSchema = z.object({
  tenant: uuidSchema,
  template_id: uuidSchema,
  template_line_id: uuidSchema,
  template_line_name: z.string(),
  contract_id: uuidSchema,
  contract_line_id: uuidSchema,
  contract_line_name: z.string(),
  line_type: planTypeSchema,
  contract_line_type: planTypeSchema,
  billing_frequency: billingFrequencySchema,
  billing_timing: z.enum(['arrears', 'advance']),
  cadence_owner: cadenceOwnerSchema,
  display_order: z.number().int(),
  custom_rate: z.number().nullable(),
  base_rate: z.number().nullable(),
  rate: z.number().nullable(),
  enable_proration: z.boolean(),
  billing_cycle_alignment: billingCycleAlignmentSchema,
  invoice_line_description: z.string().nullable(),
  invoice_line_subtitle: z.string().nullable(),
  minimum_billable_time: z.number().nullable(),
  round_up_to_nearest: z.number().nullable(),
  service_category: uuidSchema.nullable(),
  is_active: z.boolean(),
  created_at: z.union([z.string().datetime(), z.date()]),
  updated_at: z.union([z.string().datetime(), z.date()]),
});

export const contractTemplateResponseSchema = z.object({
  tenant: uuidSchema,
  template_id: uuidSchema,
  template_name: z.string(),
  template_description: z.string().nullable(),
  default_billing_frequency: billingFrequencySchema,
  template_status: contractStatusSchema,
  template_metadata: z.record(z.string(), z.unknown()).nullable(),
  currency_code: z.string().length(3),
  created_at: z.union([z.string().datetime(), z.date()]),
  updated_at: z.union([z.string().datetime(), z.date()]),
  lines: z.array(contractTemplateLineResponseSchema).optional(),
});

// ============================================================================
// EXPORT TYPES FOR TYPESCRIPT
// ============================================================================

export type ContractTemplateListQuery = z.infer<typeof contractTemplateListQuerySchema>;
export type UpdateContractTemplateLineData = z.infer<typeof updateContractTemplateLineSchema>;
export type ContractTemplateLineResponse = z.infer<typeof contractTemplateLineResponseSchema>;
export type ContractTemplateResponse = z.infer<typeof contractTemplateResponseSchema>;

export type CreateContractLineData = z.infer<typeof createContractLineSchema>;
export type UpdateContractLineData = z.infer<typeof updateContractLineSchema>;
export type ContractLineResponse = z.infer<typeof contractLineResponseSchema>;
export type ContractLineFilterData = z.infer<typeof contractLineFilterSchema>;

export type CreateFixedPlanConfigData = z.infer<typeof createFixedPlanConfigSchema>;
export type UpdateFixedPlanConfigData = z.infer<typeof updateFixedPlanConfigSchema>;
export type FixedPlanConfigResponse = z.infer<typeof fixedPlanConfigResponseSchema>;
export type CombinedFixedPlanConfigResponse = z.infer<typeof combinedFixedPlanConfigResponseSchema>;

export type PlanServiceConfigurationResponse = z.infer<typeof planServiceConfigurationSchema>;
export type CreatePlanServiceFixedConfigData = z.infer<typeof createPlanServiceFixedConfigSchema>;
export type CreatePlanServiceHourlyConfigData = z.infer<typeof createPlanServiceHourlyConfigSchema>;
export type CreatePlanServiceUsageConfigData = z.infer<typeof createPlanServiceUsageConfigSchema>;
export type CreatePlanServiceBucketConfigData = z.infer<typeof createPlanServiceBucketConfigSchema>;

export type AddServiceToPlanData = z.infer<typeof addServiceToPlanSchema>;
export type UpdatePlanServiceData = z.infer<typeof updatePlanServiceSchema>;
export type PlanServiceWithConfigResponse = z.infer<typeof planServiceWithConfigResponseSchema>;

export type CreateRateTierData = z.infer<typeof createRateTierSchema>;
export type RateTierResponse = z.infer<typeof rateTierSchema>;
export type CreateUserTypeRateData = z.infer<typeof createUserTypeRateSchema>;
export type UserTypeRateResponse = z.infer<typeof userTypeRateSchema>;

export type CreateContractData = z.infer<typeof createContractSchema>;
export type UpdateContractData = z.infer<typeof updateContractSchema>;
export type CreateContractAssignmentData = z.infer<typeof createContractAssignmentSchema>;
export type UpdateContractAssignmentData = z.infer<typeof updateContractAssignmentSchema>;
export type ContractResponse = z.infer<typeof contractResponseSchema>;
export type ContractLineMappingResponse = z.infer<typeof contractLineMappingResponseSchema>;
export type AddContractLineData = z.infer<typeof addContractLineSchema>;
export type UpdateContractAssociationData = z.infer<typeof updateContractAssociationSchema>;

export type CreateClientContractLineData = z.infer<typeof createClientContractLineSchema>;
export type UpdateClientContractLineData = z.infer<typeof updateClientContractLineSchema>;
export type ClientContractLineResponse = z.infer<typeof clientContractLineResponseSchema>;
export type CreateClientContractData = z.infer<typeof createClientContractSchema>;
export type UpdateClientContractData = z.infer<typeof updateClientContractSchema>;
export type ClientContractResponse = z.infer<typeof clientContractResponseSchema>;

export type BucketUsageResponse = z.infer<typeof bucketUsageResponseSchema>;
export type UsageMetricsResponse = z.infer<typeof usageMetricsResponseSchema>;

export type ContractFilterData = z.infer<typeof contractFilterSchema>;
export type ClientContractLineFilterData = z.infer<typeof clientContractLineFilterSchema>;

export type PlanAnalyticsResponse = z.infer<typeof planAnalyticsResponseSchema>;
export type ContractAnalyticsResponse = z.infer<typeof contractAnalyticsResponseSchema>;
export type BillingOverviewAnalytics = z.infer<typeof billingOverviewAnalyticsSchema>;

export type BulkCreateContractLinesData = z.infer<typeof bulkCreateContractLinesSchema>;
export type BulkUpdateContractLinesData = z.infer<typeof bulkUpdateContractLinesSchema>;
export type BulkDeleteContractLinesData = z.infer<typeof bulkDeleteContractLinesSchema>;
export type BulkAddServicesToPlanData = z.infer<typeof bulkAddServicesToPlanSchema>;
export type BulkRemoveServicesFromPlanData = z.infer<typeof bulkRemoveServicesFromPlanSchema>;
export type BulkAssignPlansToClientData = z.infer<typeof bulkAssignPlansToClientSchema>;
export type BulkUnassignPlansFromClientData = z.infer<typeof bulkUnassignPlansFromClientSchema>;

export type CopyContractLineData = z.infer<typeof copyContractLineSchema>;
export type CreatePlanTemplateData = z.infer<typeof createPlanTemplateSchema>;
export type PlanTemplateResponse = z.infer<typeof planTemplateResponseSchema>;
export type CreatePlanFromTemplateData = z.infer<typeof createPlanFromTemplateSchema>;

export type PlanActivationData = z.infer<typeof planActivationSchema>;
export type ClientPlanActivationData = z.infer<typeof clientPlanActivationSchema>;
