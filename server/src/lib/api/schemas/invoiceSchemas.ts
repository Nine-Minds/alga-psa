/**
 * Invoice API Schemas
 * Comprehensive Zod validation schemas for all invoice-related operations
 */

import { z } from 'zod';
import { isUnitOfMeasureCode } from '@alga-psa/core/unitOfMeasure';
import { INVOICE_FIELD_POLICY } from './invoiceFieldPolicy';
import type { InvoiceCreateField, InvoiceFieldRule, InvoiceUpdateField } from './invoiceFieldPolicy';
import { paymentTermIdSchema, paymentTermRuleSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { PREFERRED_PAYMENT_METHODS } from '@alga-psa/shared/billingClients/paymentPreferences';
import {
  uuidSchema,
  dateSchema,
  isoDateSchema,
  paginationQuerySchema,
  baseFilterSchema,
  successResponseSchema,
  paginatedResponseSchema,
  errorResponseSchema,
  bulkDeleteSchema,
  bulkUpdateSchema,
  createListQuerySchema,
  createUpdateSchema,
  baseEntitySchema,
  addressSchema,
  booleanTransform,
  numberTransform
} from './common';
import { INVOICE_STATUSES } from '../../invoices/invoiceStatusPolicy';

// ============================================================================
// Base Invoice Schemas
// ============================================================================

// Invoice status enum
const invoiceStatusSchema = z.enum(INVOICE_STATUSES);

const recurringExecutionWindowKindSchema = z.enum([
  'client_cadence_window',
  'contract_cadence_window',
]);

const recurringCadenceSourceSchema = z.enum([
  'client_schedule',
  'contract_anniversary',
]);

// Discount type enum
const discountTypeSchema = z.enum(['percentage', 'fixed']);

// Tax region schema
const taxRegionSchema = z.string().min(1).max(50);

// Monetary amount schema (stored as integers for precision)
const monetaryAmountSchema = z.number().int().min(0);

// Invoice date schemas
const invoiceDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dueDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// ============================================================================
// Invoice Item Schemas
// ============================================================================

// Base invoice item schema
const baseInvoiceItemSchema = z.object({
  item_id: uuidSchema,
  invoice_id: uuidSchema,
  service_id: uuidSchema.optional(),
  contract_line_id: uuidSchema.optional(),
  description: z.string().min(1).max(500),
  quantity: z.number().min(0),
  unit_code: z.string().refine(isUnitOfMeasureCode, 'Unknown unit of measure code').nullable().optional(),
  unit_label: z.string().trim().min(1).max(128).nullable().optional(),
  unit_price: monetaryAmountSchema,
  total_price: monetaryAmountSchema,
  tax_amount: monetaryAmountSchema,
  net_amount: monetaryAmountSchema,
  tax_region: taxRegionSchema.optional(),
  tax_rate: z.number().min(0).max(1).optional(),
  is_manual: z.boolean().default(false),
  is_taxable: z.boolean().optional(),
  is_discount: z.boolean().default(false),
  discount_type: discountTypeSchema.optional(),
  discount_percentage: z.number().min(0).max(100).optional(),
  applies_to_item_id: uuidSchema.optional(),
  applies_to_service_id: uuidSchema.optional(),
  client_contract_id: uuidSchema.optional(),
  contract_name: z.string().optional(),
  location_id: uuidSchema.optional().nullable(),
  // Accept both names during transition
  is_bundle_header: z.boolean().optional().default(false),
  parent_item_id: uuidSchema.optional(),
  rate: z.number().min(0)
});

// Create invoice item schema
// `invoice_id` is assigned server-side to the created invoice, and
// `total_price`/`net_amount` are calculated server-side from
// `unit_price`/`quantity` when omitted, so none of them is required from the
// caller on create.
const createInvoiceItemSchema = baseInvoiceItemSchema
  .omit({ item_id: true })
  .extend({
    tenant: uuidSchema.optional(),
    invoice_id: uuidSchema.optional(),
    total_price: monetaryAmountSchema.optional(),
    net_amount: monetaryAmountSchema.optional()
  });

// Update invoice item schema
const updateInvoiceItemSchema = createUpdateSchema(createInvoiceItemSchema);

// Manual invoice item schema (for manual invoice creation)
const manualInvoiceItemSchema = z.object({
  service_id: uuidSchema,
  quantity: z.number().positive(),
  description: z.string().min(1).max(500),
  rate: z.number().min(0),
  is_discount: z.boolean().default(false),
  discount_type: discountTypeSchema.optional(),
  applies_to_item_id: uuidSchema.optional(),
  applies_to_service_id: uuidSchema.optional(),
  tenant: uuidSchema.optional()
});

const recurringBillingTimingSchema = z.enum(['arrears', 'advance']);

const recurringDetailPeriodResponseSchema = z.object({
  service_period_start: z.string().datetime().nullable().optional(),
  service_period_end: z.string().datetime().nullable().optional(),
  billing_timing: recurringBillingTimingSchema.nullable().optional(),
});

// Invoice item response schema
const invoiceItemResponseSchema = baseInvoiceItemSchema
  .merge(baseEntitySchema)
  .extend({
    service_period_start: z.string().datetime().nullable().optional(),
    service_period_end: z.string().datetime().nullable().optional(),
    billing_timing: recurringBillingTimingSchema.nullable().optional(),
    recurring_detail_periods: z.array(recurringDetailPeriodResponseSchema).optional(),
  })
  .superRefine((value, ctx) => {
    const detailPeriods = value.recurring_detail_periods;

    if (detailPeriods && detailPeriods.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Canonical recurring invoice charges must omit recurring_detail_periods when no detail rows exist.',
        path: ['recurring_detail_periods'],
      });
    }
  });

// ============================================================================
// Main Invoice Schemas
// ============================================================================

// Base invoice schema
const baseInvoiceSchema = z.object({
  invoice_id: uuidSchema,
  client_id: uuidSchema,
  invoice_date: invoiceDateSchema,
  due_date: dueDateSchema,
  payment_term_id: paymentTermIdSchema.nullish(),
  payment_term_name: z.string().nullish(),
  payment_term_rule: paymentTermRuleSchema.nullish(),
  payment_term_source: z.enum(['invoice', 'profile', 'client', 'tenant', 'system']).nullish(),
  due_date_overridden: z.boolean().nullish(),
  payment_method: z.enum(PREFERRED_PAYMENT_METHODS).nullable().optional(),
  billing_profile_id: uuidSchema.nullable().optional(),
  subtotal: monetaryAmountSchema,
  tax: monetaryAmountSchema,
  total_amount: monetaryAmountSchema,
  status: invoiceStatusSchema,
  invoice_number: z.string().min(1).max(50),
  finalized_at: invoiceDateSchema.optional(),
  credit_applied: monetaryAmountSchema.default(0),
  billing_cycle_id: uuidSchema.nullable().optional(),
  is_manual: z.boolean().default(false),
  is_prepayment: z.boolean().default(false),
  // NOTE: these fields store the INVOICE WINDOW (when the cycle may be cut), not the service
  // period. Service periods live in `recurring_service_periods`. Column rename to
  // `invoice_window_*` is pending. Do not surface these as customer-facing "billing period" dates.
  billing_period_start: invoiceDateSchema.optional(),
  billing_period_end: invoiceDateSchema.optional(),
  recurring_execution_window_kind: recurringExecutionWindowKindSchema.nullable().optional(),
  recurring_cadence_source: recurringCadenceSourceSchema.nullable().optional(),
  recurring_service_period_start: z.string().datetime().nullable().optional(),
  recurring_service_period_end: z.string().datetime().nullable().optional(),
  recurring_invoice_window_start: z.string().datetime().nullable().optional(),
  recurring_invoice_window_end: z.string().datetime().nullable().optional(),
});

// Create invoice schema
const baseInvoiceShape = baseInvoiceSchema.shape;
const createInvoiceShape = Object.fromEntries(
  (Object.entries(INVOICE_FIELD_POLICY) as [string, InvoiceFieldRule][])
    .filter(([key, rule]) => key === 'tenant' || (rule.create.kind === 'writable' || !!rule.createAllows))
    .flatMap(([key, rule]) => {
      if (key === 'due_date') return [[key, dueDateSchema.optional()]];
      if (key === 'tenant') return [[key, uuidSchema.optional()]];
      if (key === 'items') return [[key, z.array(createInvoiceItemSchema).optional()]];
      const schema = (baseInvoiceShape as Record<string, z.ZodTypeAny>)[key];
      if (!schema) return [];
      // Create command defaults are optional here so policy validation sees presence
      // and can reject a non-default value rather than silently defaulting it.
      return [[key, rule.createAllows ? schema.optional() : schema]];
    }),
) as Record<string, z.ZodTypeAny>;
for (const [key, rule] of Object.entries(INVOICE_FIELD_POLICY) as [string, InvoiceFieldRule][]) {
  if (rule.create.kind === 'engine-derived') {
    createInvoiceShape[key] = z.unknown().optional().refine(
      (value) => value === undefined,
      { message: `Field '${key}' is derived from invoice items and cannot be supplied` },
    );
  }
}
const createInvoiceSchema = z.object(createInvoiceShape)
  // Nothing is stripped before the field classifier sees it. Zod's default (strip) would
  // delete keys this schema does not declare — e.g. the update-only `tax_source` — so a
  // create body carrying them would be silently ignored instead of refused. The policy in
  // invoiceFieldPolicy.ts is the single authority for what a create body may carry;
  // InvoiceService.create runs checkInvoicePayload('create', data) and returns a 400 naming
  // the field and the command that owns it.
  .passthrough();

// Update invoice schema. tax_source is update-only: a new invoice takes its
// tax source from the client/tenant default, while an existing one may be
// switched (any direction on a draft; internal -> pending_external on a
// finalized invoice that has not been exported).
// The editable set comes from INVOICE_FIELD_POLICY; lifecycle, identity and monetary
// fields are owned by dedicated commands. Strict so that a
// PUT carrying e.g. {"status":"paid"} is a 400 naming the key, never a silent no-op 200.
// Never use omit here: it would fail open when a column is added.
const updateInvoiceFields = Object.fromEntries(
  (Object.entries(INVOICE_FIELD_POLICY) as [string, InvoiceFieldRule][])
    .filter(([, rule]) => rule.update.kind === 'writable')
    .map(([key]) => [
      key,
      key === 'due_date_overridden' ? z.literal(false) : key === 'tax_source'
        ? z.enum(['internal', 'external', 'pending_external']).optional()
        : key === 'items'
          ? z.array(createInvoiceItemSchema).optional()
        : (baseInvoiceShape as Record<string, z.ZodTypeAny>)[key],
    ])
    .filter(([, schema]) => !!schema)
    .map(([key, schema]) => [key, (schema as z.ZodTypeAny).optional()]),
) as Record<string, z.ZodTypeAny>;
const updateInvoiceSchema = z.object(updateInvoiceFields).strict();

// Invoice response schema
const invoiceResponseSchema = baseInvoiceSchema.merge(baseEntitySchema).extend({
  due_date: dueDateSchema.nullable(),
  invoice_charges: z.array(invoiceItemResponseSchema).optional(),
  invoice_items: z.array(invoiceItemResponseSchema).optional(),
});

// ============================================================================
// Invoice View Model Schemas
// ============================================================================

// Client info schema for invoice view model
const invoiceClientSchema = z.object({
  name: z.string(),
  logo: z.string().optional(),
  address: z.string().optional()
});

// Contact info schema for invoice view model
const invoiceContactSchema = z.object({
  name: z.string(),
  address: z.string().optional()
});

// Invoice view model schema
const invoiceViewModelSchema = z.object({
  invoice_id: uuidSchema,
  invoice_number: z.string(),
  client_id: uuidSchema,
  client: invoiceClientSchema,
  contact: invoiceContactSchema,
  invoice_date: z.string(),
  due_date: z.string(),
  status: invoiceStatusSchema,
  subtotal: z.number(),
  tax: z.number(),
  total: z.number(),
  total_amount: z.number(),
  payment_term_id: baseInvoiceShape.payment_term_id,
  payment_term_name: baseInvoiceShape.payment_term_name,
  payment_term_rule: baseInvoiceShape.payment_term_rule,
  payment_term_source: baseInvoiceShape.payment_term_source,
  due_date_overridden: baseInvoiceShape.due_date_overridden,
  invoice_charges: z.array(invoiceItemResponseSchema),
  service_period_start: z.string().nullable().optional(),
  service_period_end: z.string().nullable().optional(),
  custom_fields: z.record(z.string(), z.any()).optional(),
  finalized_at: z.string().optional(),
  credit_applied: z.number().default(0),
  billing_cycle_id: uuidSchema.nullable().optional(),
  is_manual: z.boolean().default(false),
  recurring_execution_window_kind: recurringExecutionWindowKindSchema.nullable().optional(),
  recurring_cadence_source: recurringCadenceSourceSchema.nullable().optional(),
  recurring_service_period_start: z.string().datetime().nullable().optional(),
  recurring_service_period_end: z.string().datetime().nullable().optional(),
  recurring_invoice_window_start: z.string().datetime().nullable().optional(),
  recurring_invoice_window_end: z.string().datetime().nullable().optional(),
});

// ============================================================================
// Invoice Template Schemas
// ============================================================================

// Block type enum for invoice templates
const blockTypeSchema = z.enum(['text', 'dynamic', 'image']);

// Layout block schema
const layoutBlockSchema = z.object({
  block_id: uuidSchema,
  type: blockTypeSchema,
  content: z.string(),
  grid_column: z.number().min(1),
  grid_row: z.number().min(1),
  grid_column_span: z.number().min(1),
  grid_row_span: z.number().min(1),
  styles: z.record(z.string(), z.string())
});

// Template element schemas
const templateElementSchema = z.object({
  type: z.string(),
  position: z.object({
    column: z.number(),
    row: z.number()
  }).optional(),
  span: z.object({
    columnSpan: z.number(),
    rowSpan: z.number()
  }).optional()
});

// Invoice template schema
const invoiceTemplateSchema = z.object({
  template_id: uuidSchema,
  name: z.string().min(1).max(100),
  version: z.number().min(1).default(1),
  templateAst: z.record(z.string(), z.unknown()).nullable().optional(),
  isStandard: z.boolean().default(false),
  isClone: z.boolean().default(false),
  is_default: z.boolean().default(false)
}).merge(baseEntitySchema);

// Create invoice template schema
const createTemplateSchema = invoiceTemplateSchema.omit({
  template_id: true
});

// Update invoice template schema
const updateTemplateSchema = createUpdateSchema(createTemplateSchema);

// ============================================================================
// Invoice Operation Schemas
// ============================================================================

const recurringCadenceOwnerSchema = z.enum(['client', 'contract']);

const recurringExecutionWindowIdentitySchema = z.object({
  kind: recurringExecutionWindowKindSchema,
  scheduleKey: z.string().min(1).nullable().optional()
    .describe('Schedule of the obligation. Required when kind is client_cadence_window.'),
  periodKey: z.string().min(1).nullable().optional()
    .describe('Service period of the obligation. Required when kind is client_cadence_window.'),
  identityKey: z.string().min(1),
  cadenceOwner: recurringCadenceOwnerSchema,
  clientId: uuidSchema.optional(),
  billingCycleId: uuidSchema.nullable().optional()
    .describe('Not accepted: only null or an absent field is valid.'),
  contractId: uuidSchema.nullable().optional(),
  contractLineId: uuidSchema.nullable().optional(),
  windowStart: isoDateSchema.nullable().optional(),
  windowEnd: isoDateSchema.nullable().optional(),
  chargeStream: z.enum(['prepaid_block']).nullable().optional()
    .describe('Set for the advance fee of a prepaid block line; keep it as returned.'),
});

export const recurringDueSelectionInputSchema = z.object({
  clientId: uuidSchema,
  windowStart: isoDateSchema,
  windowEnd: isoDateSchema,
  billingCycleId: uuidSchema.nullable().optional()
    .describe('Not accepted: only null or an absent field is valid.'),
  executionWindow: recurringExecutionWindowIdentitySchema,
}).superRefine((value, ctx) => {
  if (value.executionWindow.kind === 'client_cadence_window') {
    for (const field of ['scheduleKey', 'periodKey'] as const) {
      if (!value.executionWindow[field]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom,
          message: `selector_input.executionWindow.${field} is required for client-cadence generation.`,
          path: ['executionWindow', field] });
      }
    }
  }
  if (value.billingCycleId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selector_input.billingCycleId is not accepted for recurring preview or generate requests.',
      path: ['billingCycleId'],
    });
  }

  if (value.executionWindow.billingCycleId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selector_input.executionWindow.billingCycleId is not accepted for recurring preview or generate requests.',
      path: ['executionWindow', 'billingCycleId'],
    });
  }

  if (value.executionWindow.clientId && value.executionWindow.clientId !== value.clientId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selector_input.executionWindow.clientId must match selector_input.clientId.',
      path: ['executionWindow', 'clientId'],
    });
  }

  if (value.executionWindow.windowStart && value.executionWindow.windowStart !== value.windowStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selector_input.executionWindow.windowStart must match selector_input.windowStart.',
      path: ['executionWindow', 'windowStart'],
    });
  }

  if (value.executionWindow.windowEnd && value.executionWindow.windowEnd !== value.windowEnd) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'selector_input.executionWindow.windowEnd must match selector_input.windowEnd.',
      path: ['executionWindow', 'windowEnd'],
    });
  }
});

/** Lines of one client and one invoice window that go on the same invoice. */
export const MAX_SELECTOR_INPUTS = 500;

export const recurringInvoiceSelectionRequestSchema = z.object({
  selector_input: recurringDueSelectionInputSchema.optional()
    .describe('One obligation. Send either this or selector_inputs.'),
  selector_inputs: z.array(recurringDueSelectionInputSchema).min(1).max(MAX_SELECTOR_INPUTS).optional()
    .describe('Several obligations for one invoice: same client, same invoice window and same billing profile. Post the selector_inputs of a GET /api/v1/invoices/billable-periods entry unchanged.'),
}, { error: (issue) => (issue.code === 'unrecognized_keys' ? 'Recurring preview and generate requests require selector_input and do not accept billing_cycle_id.' : undefined) }).strict().superRefine((value, ctx) => {
  if (Boolean(value.selector_input) === Boolean(value.selector_inputs)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Send exactly one of selector_input or selector_inputs.',
      path: ['selector_input'],
    });
  }
});

export const billablePeriodsQuerySchema = z.object({
  client_id: uuidSchema.describe('Client whose uninvoiced periods to list.'),
  from: isoDateSchema.optional().describe('YYYY-MM-DD. Leaves out obligations whose service period starts earlier.'),
  to: isoDateSchema.optional().describe('YYYY-MM-DD, default today. Leaves out obligations whose service period starts later. It is also the day the periods are judged due against, so a later date lists upcoming invoices. For time and usage outside every contract line, from and to compare with the end of the invoice window instead: work of April is listed with a to of May 1 or later.'),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
}).strict();

const billingProfileRefSchema = z.object({ billing_profile_id: uuidSchema, name: z.string() });

export const billablePeriodResponseSchema = z.object({
  billing_profile: billingProfileRefSchema.nullable()
    .describe('Profile the invoice is issued for, also for time and usage outside every contract line. null only when the contract of the lines is no longer assigned to the client.'),
  invoice_window_start: isoDateSchema,
  invoice_window_end: isoDateSchema.describe('Exclusive.'),
  service_period_start: isoDateSchema,
  service_period_end: isoDateSchema.describe('Exclusive.'),
  currency_code: z.string().nullable(),
  can_generate: z.boolean(),
  not_yet_due: z.boolean().describe('Nothing is wrong; the invoice window has not opened yet.'),
  available_on: isoDateSchema.nullable().describe('With not_yet_due: the day the invoice can be generated.'),
  blocked_reason: z.string().nullable(),
  warnings: z.array(z.string()),
  known_amount_cents: z.number().nullable()
    .describe('Sum of the line amounts that are known before generation, without tax and discounts. null when none is.'),
  lines: z.array(z.object({
    contract_id: uuidSchema.nullable(),
    contract_name: z.string().nullable(),
    contract_line_id: uuidSchema.nullable(),
    contract_line_name: z.string().nullable(),
    charge_type: z.enum(['Fixed', 'Hourly', 'Usage', 'Bucket', 'PrepaidBlock']).nullable(),
    service_period_start: isoDateSchema,
    service_period_end: isoDateSchema,
    amount_cents: z.number().nullable().describe('null when the amount is only calculated at generation (time, usage).'),
    can_generate: z.boolean(),
    blocked_reason: z.string().nullable(),
  })),
  selector_inputs: z.array(recurringDueSelectionInputSchema)
    .describe('Post unchanged as selector_inputs to /api/v1/invoices/preview or /api/v1/invoices/generate.'),
});

export const billablePeriodGapSchema = z.object({
  contract_line_id: uuidSchema.nullable(),
  invoice_window_start: isoDateSchema,
  invoice_window_end: isoDateSchema,
  service_period_start: isoDateSchema,
  service_period_end: isoDateSchema,
  reason: z.string(),
  detail: z.string(),
});

// Generate invoice schema
const generateInvoiceSchema = recurringInvoiceSelectionRequestSchema;

// Generate invoice number schema
const generateInvoiceNumberSchema = z.object({});

// Generate invoice PDF schema
const generateInvoicePDFSchema = z.object({
  invoice_id: uuidSchema
});

// Manual invoice request schema
const manualInvoiceRequestSchema = z.object({
  clientId: uuidSchema,
  billingProfileId: uuidSchema.optional(),
  paymentTermId: paymentTermIdSchema.nullish(),
  dueDate: dueDateSchema.optional(),
  items: z.array(manualInvoiceItemSchema).min(1),
  expirationDate: z.string().optional(),
  isPrepayment: z.boolean().default(false),
  currency_code: z.string().trim().min(3).max(3).transform((value) => value.toUpperCase()).optional(),
});

// Update manual invoice schema
const updateManualInvoiceSchema = z.object({
  invoice_id: uuidSchema,
  request: manualInvoiceRequestSchema
});

// Finalize invoice schema
const finalizeInvoiceSchema = z.object({
  invoice_id: uuidSchema,
  finalized_at: invoiceDateSchema.optional()
});

// Send invoice schema
const sendInvoiceSchema = z.object({
  invoice_id: uuidSchema,
  delivery_id: uuidSchema.optional(),
  email_addresses: z.array(z.string().email()).min(1),
  subject: z.string().optional(),
  message: z.string().optional(),
  include_pdf: z.boolean().default(true)
});

// Apply credit to invoice schema
const applyCreditSchema = z.object({
  invoice_id: uuidSchema,
  credit_amount: monetaryAmountSchema,
  transaction_id: uuidSchema.optional()
});

// Invoice payment schema
const invoicePaymentSchema = z.object({
  invoice_id: uuidSchema,
  payment_amount: monetaryAmountSchema,
  payment_method: z.string(),
  payment_date: invoiceDateSchema.optional(),
  reference_number: z.string().optional(),
  notes: z.string().optional()
});

// Invoice refund schema
const invoiceRefundSchema = z.object({
  invoice_id: uuidSchema,
  refund_amount: monetaryAmountSchema,
  reason: z.string(),
  reference_number: z.string().optional(),
  payment_id: uuidSchema.optional() // Optional link to original payment being refunded
});

// ============================================================================
// Invoice Search and Filter Schemas
// ============================================================================

// Invoice status filter
const invoiceStatusFilterSchema = z.object({
  status: z.array(invoiceStatusSchema).optional(),
  exclude_status: z.array(invoiceStatusSchema).optional()
});

// Invoice date range filter
const invoiceDateRangeSchema = z.object({
  invoice_date_from: invoiceDateSchema.optional(),
  invoice_date_to: invoiceDateSchema.optional(),
  due_date_from: invoiceDateSchema.optional(),
  due_date_to: invoiceDateSchema.optional(),
  finalized_date_from: invoiceDateSchema.optional(),
  finalized_date_to: invoiceDateSchema.optional()
});

// Invoice amount filter
const invoiceAmountFilterSchema = z.object({
  min_amount: z.number().min(0).optional(),
  max_amount: z.number().min(0).optional(),
  has_credit_applied: z.boolean().optional()
});

// Invoice client filter
const invoiceClientFilterSchema = z.object({
  client_id: z.array(uuidSchema).optional(),
  client_name: z.string().optional()
});

// Invoice type filter
const invoiceTypeFilterSchema = z.object({
  is_manual: z.boolean().optional(),
  is_prepayment: z.boolean().optional(),
  has_billing_cycle: z.boolean().optional()
});

// Comprehensive invoice filter schema
const invoiceFilterSchema = baseFilterSchema
  .merge(invoiceStatusFilterSchema)
  .merge(invoiceDateRangeSchema)
  .merge(invoiceAmountFilterSchema)
  .merge(invoiceClientFilterSchema)
  .merge(invoiceTypeFilterSchema)
  .extend({
    invoice_number: z.string().optional(),
    billing_cycle_id: uuidSchema.optional(),
    execution_window_kind: recurringExecutionWindowKindSchema.optional(),
    cadence_source: recurringCadenceSourceSchema.optional(),
  });

// Invoice list query schema
const invoiceListQuerySchema = createListQuerySchema(invoiceFilterSchema);

// ============================================================================
// Invoice Annotation Schemas
// ============================================================================

// Invoice annotation schema
const invoiceAnnotationSchema = z.object({
  annotation_id: uuidSchema,
  invoice_id: uuidSchema,
  user_id: uuidSchema,
  content: z.string().min(1).max(1000),
  is_internal: z.boolean().default(false),
  created_at: dateSchema
});

// Create invoice annotation schema
const createInvoiceAnnotationSchema = invoiceAnnotationSchema.omit({
  annotation_id: true,
  created_at: true
});

// Update invoice annotation schema
const updateInvoiceAnnotationSchema = createUpdateSchema(createInvoiceAnnotationSchema);

// ============================================================================
// Bulk Operation Schemas
// ============================================================================

// Bulk invoice status update
const bulkInvoiceStatusUpdateSchema = z.object({
  invoice_ids: z.array(uuidSchema).min(1).max(100),
  status: invoiceStatusSchema,
  // Workflow-controlled: finalization has its own command.
  finalized_at: z.never({ message: 'finalized_at cannot be set through bulk status update; use the finalize command' }).optional()
});

// Bulk invoice send
const bulkInvoiceSendSchema = z.object({
  invoice_ids: z.array(uuidSchema).min(1).max(50),
  email_template: z.string().optional(),
  include_pdf: z.boolean().default(true)
});

// Bulk invoice delete
const bulkInvoiceDeleteSchema = bulkDeleteSchema;

// Bulk invoice credit application
const bulkInvoiceCreditSchema = z.object({
  invoice_ids: z.array(uuidSchema).min(1).max(100),
  credit_amount_per_invoice: monetaryAmountSchema
});

// ============================================================================
// Tax Calculation Schemas
// ============================================================================

// Tax calculation request
const taxCalculationRequestSchema = z.object({
  client_id: uuidSchema,
  amount: monetaryAmountSchema,
  tax_region: taxRegionSchema,
  calculation_date: invoiceDateSchema.optional()
});

// Tax calculation response
const taxCalculationResponseSchema = z.object({
  tax_amount: monetaryAmountSchema,
  tax_rate: z.number().min(0).max(1),
  tax_region: taxRegionSchema,
  calculation_date: invoiceDateSchema
});

// ============================================================================
// Recurring Invoice Schemas
// ============================================================================

// Recurrence frequency enum
const recurrenceFrequencySchema = z.enum([
  'daily',
  'weekly', 
  'monthly',
  'quarterly',
  'annually'
]);

// Recurring invoice template schema
const recurringTemplateSchema = z.object({
  template_id: uuidSchema,
  client_id: uuidSchema,
  name: z.string().min(1).max(100),
  frequency: recurrenceFrequencySchema,
  start_date: invoiceDateSchema,
  end_date: invoiceDateSchema.optional(),
  next_generation_date: invoiceDateSchema,
  is_active: z.boolean().default(true),
  invoice_template: createInvoiceSchema,
  max_generations: z.number().min(1).optional()
}).merge(baseEntitySchema);

// Create recurring invoice template
const createRecurringTemplateSchema = recurringTemplateSchema.omit({
  template_id: true,
  next_generation_date: true
});

// Update recurring invoice template
const updateRecurringTemplateSchema = createUpdateSchema(createRecurringTemplateSchema);

// ============================================================================
// Invoice Preview Schemas
// ============================================================================

// Invoice preview request
const invoicePreviewRequestSchema = recurringInvoiceSelectionRequestSchema;

// Invoice preview response
const invoicePreviewResponseSchema = z.union([
  z.object({
    success: z.literal(true),
    data: z.object({
      invoiceNumber: z.string(),
      issueDate: z.string(),
      dueDate: z.string(), 
      customer: z.object({
        name: z.string(),
        address: z.string()
      }),
      tenantClient: z.object({
        name: z.string(),
        address: z.string(),
        logoUrl: z.string().nullable()
      }).nullable(),
      items: z.array(z.object({
        id: z.string(),
        description: z.string(),
        quantity: z.number(),
        unitPrice: z.number(),
        total: z.number()
      })),
      subtotal: z.number(),
      tax: z.number(),
      total: z.number()
    })
  }),
  z.object({
    success: z.literal(false),
    error: z.string()
  })
]);

// ============================================================================
// Response Schemas
// ============================================================================

// Invoice list response
const invoiceListResponseSchema = paginatedResponseSchema.extend({
  data: z.array(invoiceResponseSchema)
});

// Single invoice response
const singleInvoiceResponseSchema = successResponseSchema.extend({
  data: invoiceResponseSchema
});

// Invoice view model response
const invoiceViewModelResponseSchema = successResponseSchema.extend({
  data: invoiceViewModelSchema
});

// Invoice PDF generation response
const invoicePDFResponseSchema = successResponseSchema.extend({
  data: z.object({
    file_id: uuidSchema,
    download_url: z.string().url().optional()
  })
});

// Invoice template list response
const invoiceTemplateListResponseSchema = paginatedResponseSchema.extend({
  data: z.array(invoiceTemplateSchema)
});

// Invoice annotation list response  
const invoiceAnnotationListResponseSchema = paginatedResponseSchema.extend({
  data: z.array(invoiceAnnotationSchema)
});

// Tax calculation list response
const taxCalculationListResponseSchema = successResponseSchema.extend({
  data: z.array(taxCalculationResponseSchema)
});

// ============================================================================
// Route Parameter Schemas
// ============================================================================

// Invoice ID parameter
const invoiceIdParamSchema = z.object({
  invoice_id: uuidSchema
});

// Invoice item ID parameter
const invoiceItemIdParamSchema = z.object({
  item_id: uuidSchema
});

// Template ID parameter
const templateIdParamSchema = z.object({
  template_id: uuidSchema
});

// Annotation ID parameter
const annotationIdParamSchema = z.object({
  annotation_id: uuidSchema
});

// ============================================================================
// Validation Helpers
// ============================================================================

// Validate invoice number format
export function validateInvoiceNumber(value: string): boolean {
  // Customize based on your invoice numbering scheme
  const invoiceNumberRegex = /^[A-Z]{2,5}-\d{4,8}$/;
  return invoiceNumberRegex.test(value);
}

// Validate monetary amounts
export function validateMonetaryAmount(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

// Validate tax rate
export function validateTaxRate(value: number): boolean {
  return value >= 0 && value <= 1;
}

// Validate discount percentage
export function validateDiscountPercentage(value: number): boolean {
  return value >= 0 && value <= 100;
}

// ============================================================================
// Export Schema Types
// ============================================================================

// Export all schema types for TypeScript integration
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>;
export type DiscountType = z.infer<typeof discountTypeSchema>;
export type InvoiceItem = z.infer<typeof baseInvoiceItemSchema>;
export type CreateInvoiceItem = z.infer<typeof createInvoiceItemSchema>;
export type UpdateInvoiceItem = z.infer<typeof updateInvoiceItemSchema>;
export type ManualInvoiceItem = z.infer<typeof manualInvoiceItemSchema>;
export type Invoice = z.infer<typeof baseInvoiceSchema>;
type InvoiceBase = z.infer<typeof baseInvoiceSchema>;
type RequiredCreateInvoiceField = 'client_id' | 'invoice_date';
export type CreateInvoice = Pick<InvoiceBase, RequiredCreateInvoiceField>
  & Partial<Pick<InvoiceBase, Exclude<Extract<InvoiceCreateField, keyof InvoiceBase>, RequiredCreateInvoiceField>>>
  & { tenant?: string; items?: CreateInvoiceItem[] };
export type UpdateInvoice = Partial<Pick<InvoiceBase, Extract<InvoiceUpdateField, keyof InvoiceBase>>>
  & { items?: CreateInvoiceItem[]; tax_source?: 'internal' | 'external' | 'pending_external' };
export type InvoiceResponse = z.infer<typeof invoiceResponseSchema>;
export type InvoiceViewModel = z.infer<typeof invoiceViewModelSchema>;
export type InvoiceTemplate = z.infer<typeof invoiceTemplateSchema>;
export type CreateInvoiceTemplate = z.infer<typeof createTemplateSchema>;
export type UpdateInvoiceTemplate = z.infer<typeof updateTemplateSchema>;
export type GenerateInvoice = z.infer<typeof generateInvoiceSchema>;
export type BillablePeriodsQuery = z.infer<typeof billablePeriodsQuerySchema>;
export type BillablePeriod = z.infer<typeof billablePeriodResponseSchema>;
export type BillablePeriodGap = z.infer<typeof billablePeriodGapSchema>;
export type ManualInvoiceRequest = z.infer<typeof manualInvoiceRequestSchema>;
export type UpdateManualInvoice = z.infer<typeof updateManualInvoiceSchema>;
export type FinalizeInvoice = z.infer<typeof finalizeInvoiceSchema>;
export type SendInvoice = z.infer<typeof sendInvoiceSchema>;
export type ApplyCredit = z.infer<typeof applyCreditSchema>;
export type InvoicePayment = z.infer<typeof invoicePaymentSchema>;
export type InvoiceRefund = z.infer<typeof invoiceRefundSchema>;
export type InvoiceFilter = z.infer<typeof invoiceFilterSchema>;
export type InvoiceListQuery = z.infer<typeof invoiceListQuerySchema>;
export type InvoiceAnnotation = z.infer<typeof invoiceAnnotationSchema>;
export type CreateInvoiceAnnotation = z.infer<typeof createInvoiceAnnotationSchema>;
export type UpdateInvoiceAnnotation = z.infer<typeof updateInvoiceAnnotationSchema>;
export type BulkInvoiceStatusUpdate = z.infer<typeof bulkInvoiceStatusUpdateSchema>;
export type BulkInvoiceSend = z.infer<typeof bulkInvoiceSendSchema>;
export type BulkInvoiceDelete = z.infer<typeof bulkInvoiceDeleteSchema>;
export type BulkInvoiceCredit = z.infer<typeof bulkInvoiceCreditSchema>;
export type TaxCalculationRequest = z.infer<typeof taxCalculationRequestSchema>;
export type TaxCalculationResponse = z.infer<typeof taxCalculationResponseSchema>;
export type RecurringInvoiceTemplate = z.infer<typeof recurringTemplateSchema>;
export type CreateRecurringInvoiceTemplate = z.infer<typeof createRecurringTemplateSchema>;
export type UpdateRecurringInvoiceTemplate = z.infer<typeof updateRecurringTemplateSchema>;
export type InvoicePreviewRequest = z.infer<typeof invoicePreviewRequestSchema>;
export type InvoicePreviewResponse = z.infer<typeof invoicePreviewResponseSchema>;

// ============================================================================
// Export All Schemas
// ============================================================================

export {
  // Base schemas
  invoiceStatusSchema,
  discountTypeSchema,
  taxRegionSchema,
  monetaryAmountSchema,
  invoiceDateSchema,
  dueDateSchema,
  
  // Invoice item schemas
  baseInvoiceItemSchema,
  createInvoiceItemSchema,
  updateInvoiceItemSchema,
  manualInvoiceItemSchema,
  invoiceItemResponseSchema,
  
  // Main invoice schemas
  baseInvoiceSchema,
  createInvoiceSchema,
  updateInvoiceSchema,
  invoiceResponseSchema,
  
  // View model schemas
  invoiceClientSchema,
  invoiceContactSchema,
  invoiceViewModelSchema,
  
  // Template schemas
  blockTypeSchema,
  layoutBlockSchema,
  templateElementSchema,
  invoiceTemplateSchema,
  createTemplateSchema,
  updateTemplateSchema,
  
  // Operation schemas
  generateInvoiceSchema,
  generateInvoiceNumberSchema,
  generateInvoicePDFSchema,
  manualInvoiceRequestSchema,
  updateManualInvoiceSchema,
  finalizeInvoiceSchema,
  sendInvoiceSchema,
  applyCreditSchema,
  invoicePaymentSchema,
  
  // Filter and search schemas
  invoiceStatusFilterSchema,
  invoiceDateRangeSchema,
  invoiceAmountFilterSchema,
  invoiceClientFilterSchema,
  invoiceTypeFilterSchema,
  invoiceFilterSchema,
  invoiceListQuerySchema,
  
  // Annotation schemas
  invoiceAnnotationSchema,
  createInvoiceAnnotationSchema,
  updateInvoiceAnnotationSchema,
  
  // Bulk operation schemas
  bulkInvoiceStatusUpdateSchema,
  bulkInvoiceSendSchema,
  bulkInvoiceDeleteSchema,
  bulkInvoiceCreditSchema,
  
  // Tax schemas
  taxCalculationRequestSchema,
  taxCalculationResponseSchema,
  
  // Recurring invoice schemas
  recurrenceFrequencySchema,
  recurringTemplateSchema,
  createRecurringTemplateSchema,
  updateRecurringTemplateSchema,
  
  // Preview schemas
  invoicePreviewRequestSchema,
  invoicePreviewResponseSchema,
  
  // Response schemas
  invoiceListResponseSchema,
  singleInvoiceResponseSchema,
  invoiceViewModelResponseSchema,
  invoicePDFResponseSchema,
  invoiceTemplateListResponseSchema,
  invoiceAnnotationListResponseSchema,
  taxCalculationListResponseSchema,
  
  // Parameter schemas
  invoiceIdParamSchema,
  invoiceItemIdParamSchema,
  templateIdParamSchema,
  annotationIdParamSchema
};
