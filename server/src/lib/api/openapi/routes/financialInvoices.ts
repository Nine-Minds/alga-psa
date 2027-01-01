import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import type { ApiResponseSpec } from '../types';
import { PREFERRED_PAYMENT_METHODS } from '@alga-psa/shared/billingClients/paymentPreferences';
import type { InvoiceUpdateField } from '../../schemas/invoiceUpdateFields';
import {
  billablePeriodGapSchema,
  billablePeriodResponseSchema,
  billablePeriodsQuerySchema,
  recurringInvoiceSelectionRequestSchema,
} from '../../schemas/invoiceSchemas';
import { taxRateListQuerySchema, taxRateListResponseSchema } from '../../schemas/financialSchemas';

const DRAFT_CONTRACT_NOTE =
  'Periods and amounts exist only once the contract, its assignment and the line are active. For a draft contract, GET /api/v1/contracts/{contractId}/billing-trace shows which profile each line will be invoiced on.';

export function registerFinancialInvoiceRoutes(registry: ApiOpenApiRegistry) {
  const billingAnalyticsTag = 'Billing Analytics';
  const financialTag = 'Financial';
  const invoiceTag = 'Invoices';

  const UuidIdParam = registry.registerSchema(
    'FinancialInvoiceUuidIdParam',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Path UUID parameter resolved by ApiBaseController.extractIdFromPath().'),
    }),
  );

  const ApiError = registry.registerSchema(
    'FinancialInvoiceApiError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const ApiSuccess = registry.registerSchema(
    'FinancialInvoiceApiSuccess',
    zOpenApi.object({
      data: zOpenApi.union([
        zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
        zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())),
      ]),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const ApiPaginated = registry.registerSchema(
    'FinancialInvoiceApiPaginated',
    zOpenApi.object({
      data: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
        hasNext: zOpenApi.boolean(),
        hasPrev: zOpenApi.boolean(),
      }),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const FinancialListQuery = registry.registerSchema(
    'FinancialListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      search: zOpenApi.string().optional(),
      created_from: zOpenApi.string().optional(),
      created_to: zOpenApi.string().optional(),
      updated_from: zOpenApi.string().optional(),
      updated_to: zOpenApi.string().optional(),
      client_id: zOpenApi.string().guid().optional(),
      invoice_id: zOpenApi.string().guid().optional(),
      type: zOpenApi.string().optional(),
      status: zOpenApi.string().optional(),
      amount_min: zOpenApi.string().optional(),
      amount_max: zOpenApi.string().optional(),
      include_expired: zOpenApi.enum(['true', 'false']).optional(),
      expiring_soon: zOpenApi.enum(['true', 'false']).optional(),
      has_remaining: zOpenApi.enum(['true', 'false']).optional(),
      has_expiration: zOpenApi.enum(['true', 'false']).optional(),
      date_from: zOpenApi.string().optional(),
      date_to: zOpenApi.string().optional(),
      group_by: zOpenApi.enum(['day', 'week', 'month']).optional(),
      include_projections: zOpenApi.enum(['true', 'false']).optional(),
      as_of_date: zOpenApi.string().optional(),
    }),
  );

  const InvoiceListQuery = registry.registerSchema(
    'InvoiceListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      include_items: zOpenApi.enum(['true', 'false']).optional(),
      include_client: zOpenApi.enum(['true', 'false']).optional(),
      include_billing_cycle: zOpenApi.enum(['true', 'false']).optional(),
      include_transactions: zOpenApi.enum(['true', 'false']).optional(),
      q: zOpenApi.string().optional(),
      from: zOpenApi.string().optional(),
      to: zOpenApi.string().optional(),
      format: zOpenApi.enum(['json', 'csv']).optional(),
    }).catchall(zOpenApi.string()),
  );

  const FinancialInvoiceListQuery = registry.registerSchema(
    'FinancialInvoiceListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi
        .string()
        .optional()
        .describe('Sort field. One of created_at, updated_at, invoice_number, invoice_date, due_date, total_amount, status (defaults to created_at).'),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      search: zOpenApi.string().optional().describe('Matches invoice_number or client name.'),
      created_from: zOpenApi.string().optional(),
      created_to: zOpenApi.string().optional(),
      updated_from: zOpenApi.string().optional(),
      updated_to: zOpenApi.string().optional(),
      is_active: zOpenApi.enum(['true', 'false']).optional(),
      client_id: zOpenApi.string().guid().optional(),
      status: zOpenApi
        .enum(['draft', 'sent', 'paid', 'overdue', 'cancelled', 'pending', 'prepayment', 'partially_applied'])
        .optional(),
      billing_cycle_id: zOpenApi.string().guid().optional(),
      due_date_from: zOpenApi.string().optional(),
      due_date_to: zOpenApi.string().optional(),
      amount_min: zOpenApi.string().optional(),
      amount_max: zOpenApi.string().optional(),
      is_manual: zOpenApi.enum(['true', 'false']).optional(),
      has_credit_applied: zOpenApi.enum(['true', 'false']).optional(),
    }),
  );

  const FinancialPaymentMethodListQuery = registry.registerSchema(
    'FinancialPaymentMethodListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi
        .string()
        .optional()
        .describe('Sort field. One of created_at, updated_at, type, is_default (defaults to created_at).'),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      search: zOpenApi.string().optional().describe('Matches client name or card last4.'),
      created_from: zOpenApi.string().optional(),
      created_to: zOpenApi.string().optional(),
      updated_from: zOpenApi.string().optional(),
      updated_to: zOpenApi.string().optional(),
      is_active: zOpenApi.enum(['true', 'false']).optional(),
      client_id: zOpenApi.string().guid().optional(),
      type: zOpenApi.enum(['credit_card', 'bank_account']).optional(),
      is_default: zOpenApi.enum(['true', 'false']).optional(),
      exclude_deleted: zOpenApi
        .enum(['true', 'false'])
        .optional()
        .describe('Exclude soft-deleted payment methods. Defaults to true.'),
    }),
  );

  const InvoicePdfBinary = registry.registerSchema(
    'InvoicePdfBinary',
    zOpenApi.string().openapi({ format: 'binary' }).describe('Raw PDF file bytes (application/pdf).'),
  );

  const ExecutionIdQuery = registry.registerSchema(
    'InvoiceExecutionIdQuery',
    zOpenApi.object({
      execution_id: zOpenApi.string().optional(),
      reason: zOpenApi.string().optional(),
    }),
  );

  const BillingOverviewResponse = registry.registerSchema(
    'BillingOverviewResponse',
    zOpenApi.object({
      data: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
      count: zOpenApi.number().optional(),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const CalculateBillingBody = registry.registerSchema(
    'FinancialCalculateBillingBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      period_start: zOpenApi.string(),
      period_end: zOpenApi.string(),
    }),
  );

  const ApplyCreditToInvoiceBody = registry.registerSchema(
    'FinancialApplyCreditToInvoiceBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      invoice_id: zOpenApi.string().guid(),
      requested_amount: zOpenApi.number().min(0),
    }),
  );

  const PrepaymentInvoiceBody = registry.registerSchema(
    'FinancialPrepaymentInvoiceBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      amount: zOpenApi.number().min(0),
      manual_expiration_date: zOpenApi.string().optional(),
    }),
  );

  const TransferCreditBody = registry.registerSchema(
    'FinancialTransferCreditBody',
    zOpenApi.object({
      source_credit_id: zOpenApi.string().guid(),
      target_client_id: zOpenApi.string().guid(),
      amount: zOpenApi.number().min(0),
      user_id: zOpenApi.string().guid(),
      reason: zOpenApi.string().optional(),
    }),
  );

  const ValidateCreditBody = registry.registerSchema(
    'FinancialValidateCreditBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
    }),
  );

  const CreateTransactionBody = registry.registerSchema(
    'FinancialCreateTransactionBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      invoice_id: zOpenApi.string().guid().optional(),
      amount: zOpenApi.number(),
      type: zOpenApi.string(),
      status: zOpenApi.string().optional(),
      parent_transaction_id: zOpenApi.string().guid().optional(),
      description: zOpenApi.string().optional(),
      reference_number: zOpenApi.string().optional(),
      metadata: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      balance_after: zOpenApi.number(),
      expiration_date: zOpenApi.string().optional(),
      related_transaction_id: zOpenApi.string().guid().optional(),
    }),
  );

  const UpdateTransactionBody = registry.registerSchema('FinancialUpdateTransactionBody', CreateTransactionBody.partial());

  const CreatePaymentMethodBody = registry.registerSchema(
    'FinancialCreatePaymentMethodBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      type: zOpenApi.enum(['credit_card', 'bank_account']),
      last4: zOpenApi.string().length(4),
      exp_month: zOpenApi.string().optional(),
      exp_year: zOpenApi.string().optional(),
      is_default: zOpenApi.boolean().optional(),
      is_deleted: zOpenApi.boolean().optional(),
    }),
  );

  const CalculateTaxBody = registry.registerSchema(
    'FinancialCalculateTaxBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      amount: zOpenApi.number().min(0),
      tax_region: zOpenApi.string(),
      date: zOpenApi.string().optional(),
    }),
  );

  const BulkInvoiceOperationBody = registry.registerSchema(
    'FinancialBulkInvoiceOperationBody',
    zOpenApi.object({
      operation: zOpenApi.enum(['finalize', 'cancel']),
      invoice_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(50),
      parameters: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const BulkTransactionOperationBody = registry.registerSchema(
    'FinancialBulkTransactionOperationBody',
    zOpenApi.object({
      operation: zOpenApi.enum(['approve', 'reject', 'void']),
      transaction_ids: zOpenApi.array(zOpenApi.string().guid()).min(1),
      options: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const BulkCreditOperationBody = registry.registerSchema(
    'FinancialBulkCreditOperationBody',
    zOpenApi.object({
      operation: zOpenApi.enum(['expire', 'extend', 'transfer']),
      credit_ids: zOpenApi.array(zOpenApi.string().guid()).min(1),
      options: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const termSelection = zOpenApi.string().nullable().optional()
    .describe('Built-in payment term key or active tenant payment term UUID. Null inherits the billing profile or client terms.');
  const InvoiceCreateBody = registry.registerSchema(
    'InvoiceCreateBody',
    // Mirrors the create surface of INVOICE_FIELD_POLICY (schemas/invoiceFieldPolicy.ts): an
    // invoice is always created as a draft. Lifecycle (status beyond draft), credit_applied,
    // is_manual, is_prepayment and billing_cycle_id are server-owned and refused with a 400 when
    // set to a non-default value; subtotal/tax/total_amount are derived from the charges and
    // ignored if sent. None of those are published as inputs.
    zOpenApi.object({
      client_id: zOpenApi.string().guid().describe('Must be a client in the caller\'s tenant.'),
      invoice_date: zOpenApi.string(),
      due_date: zOpenApi.string().optional().describe('Manual due date (YYYY-MM-DD). Omit to calculate from payment terms.'),
      payment_term_id: termSelection,
      payment_method: zOpenApi.enum(PREFERRED_PAYMENT_METHODS).nullable().optional(),
      billing_profile_id: zOpenApi.string().guid().nullable().optional(),
      status: zOpenApi
        .enum(['draft'])
        .describe('Optional; invoices are always created as drafts. Use the finalize/send/payment commands to change status.')
        .optional(),
      items: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())).optional(),
    }).catchall(zOpenApi.unknown()).describe(
      'New draft invoice. Totals are computed from the items. status (other than draft), credit_applied, is_manual, is_prepayment and billing_cycle_id are server-owned and rejected with 400.',
    ),
  );

  // Editable billing terms only (INVOICE_UPDATE_FIELDS). Lifecycle, identity and monetary fields
  // are owned by dedicated commands and rejected by the runtime strict schema, so they are not
  // published here. `satisfies Record<InvoiceUpdateField, ...>` fails to compile if a key is added
  // to or removed from the allowlist without updating this shape (see invoiceUpdateFields.test.ts).
  // Field types mirror updateInvoiceSchema in schemas/invoiceSchemas.ts.
  const invoiceUpdateShape = {
    payment_term_id: termSelection,
    due_date_overridden: zOpenApi.literal(false).optional().describe('Send false without due_date to restore the calculated date.'),
    payment_method: zOpenApi.enum(PREFERRED_PAYMENT_METHODS).nullable().optional(),
    billing_profile_id: zOpenApi.string().guid().nullable().optional(),
    due_date: zOpenApi.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Manual due date (YYYY-MM-DD). Draft invoices only.').optional(),
    invoice_date: zOpenApi.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD. Draft invoices only.').optional(),
    items: zOpenApi
      .array(
        zOpenApi.object({
          service_id: zOpenApi.string().guid().optional(),
          contract_line_id: zOpenApi.string().guid().optional(),
          description: zOpenApi.string().min(1).max(500),
          quantity: zOpenApi.number().min(0),
          unit_code: zOpenApi.string().nullable().optional().describe('UN/ECE Rec 20 unit code (e.g. C62, HUR). Derived from unit_label or linked service_catalog when omitted.'),
          unit_label: zOpenApi.string().nullable().optional().describe('Display unit label (e.g. License, Each, Hour). Takes precedence over linked service_catalog when supplied.'),
          unit_price: zOpenApi.number().int().min(0),
          total_price: zOpenApi.number().int().min(0).optional(),
          tax_amount: zOpenApi.number().int().min(0),
          net_amount: zOpenApi.number().int().min(0).optional(),
          rate: zOpenApi.number().min(0),
          is_manual: zOpenApi.boolean().optional(),
          is_taxable: zOpenApi.boolean().optional(),
          is_discount: zOpenApi.boolean().optional(),
        }),
      )
      .describe('Replaces items on draft, non-recurring invoices only.')
      .optional(),
    tax_source: zOpenApi.enum(['internal', 'external', 'pending_external']).optional(),
  } satisfies Record<InvoiceUpdateField, unknown>;

  const InvoiceUpdateBody = registry.registerSchema('InvoiceUpdateBody', zOpenApi.object(invoiceUpdateShape).strict());

  const InvoiceManualBody = registry.registerSchema(
    'InvoiceManualBody',
    zOpenApi.object({
      clientId: zOpenApi.string().guid(),
      paymentTermId: termSelection,
      billingProfileId: zOpenApi.string().guid().optional(),
      dueDate: zOpenApi.string().optional(),
      items: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())).min(1),
      expirationDate: zOpenApi.string().optional(),
      isPrepayment: zOpenApi.boolean().optional(),
      currency_code: zOpenApi.string().min(3).max(3).optional(),
    }),
  );

  // The request schema itself, so the published fields cannot drift from the validated ones.
  const InvoiceSelectorBody = registry.registerSchema('InvoiceSelectorBody', recurringInvoiceSelectionRequestSchema);

  const InvoiceFinalizeBody = registry.registerSchema(
    'InvoiceFinalizeBody',
    zOpenApi.object({
      finalized_at: zOpenApi.string().optional(),
    }),
  );

  const InvoiceSendBody = registry.registerSchema(
    'InvoiceSendBody',
    zOpenApi.object({
      delivery_id: zOpenApi.string().uuid().optional().describe('Reuse the same ID and email options to retry. Use a fresh UUID for an intentional resend.'),
      email_addresses: zOpenApi.array(zOpenApi.string().email()).min(1),
      subject: zOpenApi.string().optional(),
      message: zOpenApi.string().optional(),
      include_pdf: zOpenApi.boolean().optional(),
    }),
  );

  const InvoiceCreditBody = registry.registerSchema(
    'InvoiceCreditBody',
    zOpenApi.object({
      credit_amount: zOpenApi.number().int().min(0),
      transaction_id: zOpenApi.string().guid().optional(),
    }),
  );

  const InvoicePaymentBody = registry.registerSchema(
    'InvoicePaymentBody',
    zOpenApi.object({
      payment_amount: zOpenApi.number().int().min(0),
      payment_method: zOpenApi.string(),
      payment_date: zOpenApi.string().optional(),
      reference_number: zOpenApi.string().optional(),
      notes: zOpenApi.string().optional(),
    }),
  );

  const InvoiceTaxBody = registry.registerSchema(
    'InvoiceTaxBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      amount: zOpenApi.number().int().min(0),
      tax_region: zOpenApi.string(),
      calculation_date: zOpenApi.string().optional(),
    }),
  );

  const InvoiceBulkStatusBody = registry.registerSchema(
    'InvoiceBulkStatusBody',
    zOpenApi.object({
      invoice_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(100),
      status: zOpenApi.enum(['draft', 'sent', 'paid', 'overdue', 'cancelled', 'pending', 'prepayment', 'partially_applied']),
    }),
  );

  const InvoiceBulkSendBody = registry.registerSchema(
    'InvoiceBulkSendBody',
    zOpenApi.object({
      invoice_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(50),
      email_template: zOpenApi.string().optional(),
      include_pdf: zOpenApi.boolean().optional(),
    }),
  );

  const InvoiceBulkDeleteBody = registry.registerSchema(
    'InvoiceBulkDeleteBody',
    zOpenApi.object({
      ids: zOpenApi.array(zOpenApi.string().guid()).min(1),
      force: zOpenApi.boolean().optional(),
    }),
  );

  const InvoiceBulkCreditBody = registry.registerSchema(
    'InvoiceBulkCreditBody',
    zOpenApi.object({
      invoice_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(100),
      credit_amount_per_invoice: zOpenApi.number().int().min(0),
    }),
  );

  const InvoiceRecurringCreateBody = registry.registerSchema(
    'InvoiceRecurringCreateBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      name: zOpenApi.string(),
      frequency: zOpenApi.enum(['daily', 'weekly', 'monthly', 'quarterly', 'annually']),
      start_date: zOpenApi.string(),
      end_date: zOpenApi.string().optional(),
      is_active: zOpenApi.boolean().optional(),
      invoice_template: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
      max_generations: zOpenApi.number().optional(),
    }),
  );

  const commonExtensions = {
    'x-tenant-scoped': true,
    'x-auth-mechanism': 'x-api-key header validated in ApiBaseController.authenticate()',
    'x-tenant-header': 'x-tenant-id (optional; otherwise tenant inferred from key)',
  };

  const contextGapExtensions = {
    'x-tenant-scoped': true,
    'x-auth-source': 'middleware API-key presence check only',
    'x-request-context-required': true,
    'x-request-context-wiring-gap': true,
  };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/billing-analytics/overview',
    summary: 'Get billing overview analytics',
    description:
      'Maps to ApiContractLineController.getBillingOverviewAnalytics() and returns tenant billing overview analytics. Authenticated and tenant-scoped via withApiKeyRouteAuth (req.context is populated before the handler runs). Requires billing:read.',
    tags: [billingAnalyticsTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Billing analytics payload returned.', schema: BillingOverviewResponse },
      403: { description: 'Permission denied: billing:read is required.', schema: ApiError },
      500: { description: 'Request context missing or other server failure.', schema: ApiError },
    },
    extensions: contextGapExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/billing/calculate',
    summary: 'Calculate client billing charges',
    description: 'Calculates billing for one client and billing window using FinancialService.calculateBilling(). Requires financial:read permission.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CalculateBillingBody } },
    responses: {
      200: { description: 'Billing calculation returned.', schema: ApiSuccess },
      400: { description: 'Invalid billing calculation payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected billing calculation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/billing/payment-terms',
    summary: 'List billing payment terms',
    description: 'Returns payment terms from FinancialService.getPaymentTerms().',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Payment terms returned.', schema: ApiSuccess },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected payment terms failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  const financialBulkRoutes: Array<[string, string, string, any, Record<string, unknown>]> = [
    ['/api/v1/financial/bulk/invoices', 'Run bulk invoice operation', 'FinancialService.bulkInvoiceOperation() runs finalize or cancel against the canonical invoice engines (1–50 ids). finalize requires invoice:finalize; cancel voids eligible invoices through the canonical void engine (invoice:void, plus accounting_integrations:remote_mutate when an accounting integration is connected). Each id runs independently; per-id results carry success, error and outcome (finalized/voided). Bulk send is unsupported. The standalone send endpoint requires a finalized invoice. apply_credit is unsupported: use POST /api/v1/financial/invoices/{id}/credit.', BulkInvoiceOperationBody, {}],
    ['/api/v1/financial/bulk/transactions', 'Run bulk transaction operation', 'FinancialService.bulkTransactionOperation() applies approve/reject/reverse to existing transactions (1–100 ids). reverse posts a compensating transaction linked to the original via related_transaction_id, recomputes the running balance, and syncs the client credit balance for credit-type transactions. Returns per-id results { total_requested, successful, failed, results[] }.', BulkTransactionOperationBody, {}],
    ['/api/v1/financial/bulk/credits', 'Run bulk credit operation', 'FinancialService.bulkCreditOperation() applies expire/extend_expiration/transfer to existing credits (1–100 ids). expire forfeits the remaining amount via a credit_expiration transaction and reduces the client balance; extend_expiration sets a new expiration_date; transfer moves the remaining amount to parameters.target_client_id. Returns per-id results { total_requested, successful, failed, results[] }.', BulkCreditOperationBody, {}],
  ];

  for (const [path, summary, description, schema, extraExtensions] of financialBulkRoutes) {
    registry.registerRoute({
      method: 'post',
      path,
      summary,
      description,
      tags: [financialTag],
      security: [{ ApiKeyAuth: [] }],
      request: { body: { schema } },
      responses: {
        200: { description: 'Bulk operation processed.', schema: ApiSuccess },
        400: { description: 'Invalid bulk operation payload.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: 'financial:update permission denied.', schema: ApiError },
        500: { description: 'Unexpected bulk operation failure.', schema: ApiError },
      },
      extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'update', ...extraExtensions },
      edition: 'both',
    });
  }

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/credits',
    summary: 'List credit balances and records',
    description: 'Lists credits with filters using FinancialService.listClientCredits().',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: FinancialListQuery },
    responses: {
      200: { description: 'Paginated credit records returned.', schema: ApiPaginated },
      400: { description: 'Invalid credit query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected credit listing failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  const financialCreditMutationRoutes: Array<[string, string, string, any, string, Record<string, unknown>?]> = [
    ['/api/v1/financial/credits/apply', 'Apply credit to invoice', 'Applies client credit to an invoice via FinancialService.applyCreditToInvoice().', ApplyCreditToInvoiceBody, 'update'],
    ['/api/v1/financial/credits/prepayment', 'Create prepayment invoice', 'Creates a prepayment invoice and corresponding credit allocation.', PrepaymentInvoiceBody, 'create'],
    ['/api/v1/financial/credits/transfer', 'Transfer credit between clients', 'Transfers credit between clients via FinancialService.transferCredit().', TransferCreditBody, 'transfer'],
    ['/api/v1/financial/credits/validate', 'Validate client credit balance', 'Validates whether a client has sufficient usable credit.', ValidateCreditBody, 'read'],
  ];

  for (const [path, summary, description, schema, action] of financialCreditMutationRoutes) {
    registry.registerRoute({
      method: 'post',
      path,
      summary,
      description,
      tags: [financialTag],
      security: [{ ApiKeyAuth: [] }],
      request: { body: { schema } },
      responses: {
        200: { description: 'Credit operation completed.', schema: ApiSuccess },
        201: { description: 'Credit operation created a new record.', schema: ApiSuccess },
        400: { description: 'Invalid request payload.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: `financial:${action} permission denied.`, schema: ApiError },
        500: { description: 'Unexpected credit operation failure.', schema: ApiError },
      },
      extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': action },
      edition: 'both',
    });
  }

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/invoices',
    summary: 'List invoices',
    description:
      'Returns a paginated list of invoices for the tenant. Maps to ApiFinancialController.listInvoices() → FinancialService.listInvoices(), filtered and sorted by the supplied query parameters. Each item carries the invoice record (including client_name) plus HATEOAS links.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: FinancialInvoiceListQuery },
    responses: {
      200: { description: 'Paginated invoice list returned.', schema: ApiPaginated },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected listing failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'financial',
      'x-rbac-action': 'read',
      'x-controller-method': 'ApiFinancialController.listInvoices()',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/invoices/{id}/finalize',
    summary: 'Finalize financial invoice (maps to generic update)',
    description:
      'Despite route naming, the handler calls ApiFinancialController.update() which performs generic financial update validation and update semantics. Path id is extracted as financial resource id and processed by FinancialService.update().',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: UuidIdParam,
      body: { schema: UpdateTransactionBody },
    },
    responses: {
      200: { description: 'Financial resource updated.', schema: ApiSuccess },
      400: { description: 'Invalid id or payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:update permission denied.', schema: ApiError },
      404: { description: 'Financial resource not found.', schema: ApiError },
      500: { description: 'Unexpected update failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'financial',
      'x-rbac-action': 'update',
      'x-route-to-controller-mismatch': true,
      'x-controller-method': 'ApiFinancialController.update()',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/invoices/{id}/items',
    summary: 'Add financial invoice item (maps to generic create)',
    description:
      'Route maps to ApiFinancialController.create(), which validates createTransactionSchema and creates a financial transaction. The path {id} is not consumed by create().',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: UuidIdParam,
      body: { schema: CreateTransactionBody },
    },
    responses: {
      201: { description: 'Financial transaction created.', schema: ApiSuccess },
      400: { description: 'Invalid request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:create permission denied.', schema: ApiError },
      500: { description: 'Unexpected create failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'financial',
      'x-rbac-action': 'create',
      'x-route-to-controller-mismatch': true,
      'x-controller-method': 'ApiFinancialController.create()',
      'x-path-param-currently-unused': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/payment-methods',
    summary: 'List payment methods',
    description:
      'Returns a paginated list of payment methods for the tenant. Maps to ApiFinancialController.listPaymentMethods() → FinancialService.listPaymentMethods(). Soft-deleted methods are excluded by default. Each item carries the payment method record (including client_name) plus HATEOAS links.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: FinancialPaymentMethodListQuery },
    responses: {
      200: { description: 'Paginated payment method list returned.', schema: ApiPaginated },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected list failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'financial',
      'x-rbac-action': 'read',
      'x-controller-method': 'ApiFinancialController.listPaymentMethods()',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/payment-methods',
    summary: 'Create payment method',
    description: 'Creates a payment method using FinancialService.createPaymentMethod().',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CreatePaymentMethodBody } },
    responses: {
      201: { description: 'Payment method created.', schema: ApiSuccess },
      400: { description: 'Invalid request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:create permission denied.', schema: ApiError },
      500: { description: 'Unexpected payment method creation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  const financialPaymentMethodIdRoutes: Array<[string, string, string, string, any?]> = [
    ['get', '/api/v1/financial/payment-methods/{id}', 'Get payment method by id (transaction get wiring)', 'Route maps to ApiFinancialController.getById(), which fetches a financial transaction by id.', undefined],
    ['put', '/api/v1/financial/payment-methods/{id}', 'Update payment method by id (transaction update wiring)', 'Route maps to ApiFinancialController.update(), which updates generic financial resource fields.', UpdateTransactionBody],
    ['delete', '/api/v1/financial/payment-methods/{id}', 'Delete payment method by id (transaction delete wiring)', 'Route maps to ApiFinancialController.delete(), deleting a generic financial resource by id.', undefined],
  ];

  for (const [method, path, summary, description, bodySchema] of financialPaymentMethodIdRoutes) {
    registry.registerRoute({
      method: method as 'get' | 'put' | 'delete',
      path,
      summary,
      description,
      tags: [financialTag],
      security: [{ ApiKeyAuth: [] }],
      request: {
        params: UuidIdParam,
        ...(bodySchema ? { body: { schema: bodySchema } } : {}),
      },
      responses: {
        200: { description: 'Operation succeeded.', schema: ApiSuccess },
        204: { description: 'Resource deleted.', emptyBody: true },
        400: { description: 'Invalid id or request payload.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: `financial:${method === 'delete' ? 'delete' : method === 'put' ? 'update' : 'read'} permission denied.`, schema: ApiError },
        404: { description: 'Resource not found.', schema: ApiError },
        500: { description: 'Unexpected operation failure.', schema: ApiError },
      },
      extensions: {
        ...commonExtensions,
        'x-rbac-resource': 'financial',
        'x-rbac-action': method === 'delete' ? 'delete' : method === 'put' ? 'update' : 'read',
        'x-route-to-controller-mismatch': true,
      },
      edition: 'both',
    });
  }

  const financialReportRoutes: Array<[string, string, string]> = [
    ['/api/v1/financial/reports/aging', 'Get aging report', 'Returns aging buckets and summary for tenant-wide receivables or one client.'],
    ['/api/v1/financial/reports/analytics', 'Get financial analytics', 'Returns aggregate financial analytics for a date range.'],
    ['/api/v1/financial/reports/balance', 'Get account balance report', 'Returns balance summary for one client_id (required by controller).'],
  ];

  for (const [path, summary, description] of financialReportRoutes) {
    registry.registerRoute({
      method: 'get',
      path,
      summary,
      description,
      tags: [financialTag],
      security: [{ ApiKeyAuth: [] }],
      request: { query: FinancialListQuery },
      responses: {
        200: { description: 'Report returned.', schema: ApiSuccess },
        400: { description: 'Invalid report query parameters.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: 'financial:read permission denied.', schema: ApiError },
        500: { description: 'Unexpected report failure.', schema: ApiError },
      },
      extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
      edition: 'both',
    });
  }

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/tax/calculate',
    summary: 'Calculate financial tax',
    description: 'Calculates tax for a client/amount/tax_region tuple. Requires financial:read permission in current controller implementation.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CalculateTaxBody } },
    responses: {
      200: { description: 'Tax calculation returned.', schema: ApiSuccess },
      400: { description: 'Invalid tax request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected tax calculation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/tax/rates',
    summary: 'List tax rates',
    description:
      'Returns tenant-scoped tax rates. cap_amount is a safe integer in currency_code minor units, or null for no cap; zero is intentional. A null currency applies to all invoice currencies, including unresolved legacy caps. Caps apply per rate contribution and per period segment, not to component-based composite calculations. Requires financial:read, billing:read and PSA product access. This route exposes GET only; no tax-rate mutation endpoints are added.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('TaxRateListQuery', taxRateListQuerySchema) },
    responses: {
      200: { description: 'Paginated list returned.', schema: registry.registerSchema('TaxRateListResponse', taxRateListResponseSchema) },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read, billing:read or PSA product access denied.', schema: ApiError },
      500: { description: 'Unexpected list failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'financial',
      'x-rbac-action': 'read',
      'x-controller-method': 'ApiFinancialController.listTaxRates()',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/transactions',
    summary: 'List financial transactions',
    description: 'Lists transactions with advanced filtering.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: FinancialListQuery },
    responses: {
      200: { description: 'Paginated transactions returned.', schema: ApiPaginated },
      400: { description: 'Invalid transaction query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected transaction listing failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/financial/transactions',
    summary: 'Create financial transaction',
    description: 'Creates one financial transaction.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CreateTransactionBody } },
    responses: {
      201: { description: 'Transaction created.', schema: ApiSuccess },
      400: { description: 'Invalid transaction payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:create permission denied.', schema: ApiError },
      500: { description: 'Unexpected transaction creation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial/transactions/{id}',
    summary: 'Get financial transaction by id',
    description: 'Loads one financial transaction by id.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: { description: 'Transaction returned.', schema: ApiSuccess },
      400: { description: 'Invalid transaction id format.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:read permission denied.', schema: ApiError },
      404: { description: 'Transaction not found.', schema: ApiError },
      500: { description: 'Unexpected transaction retrieval failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/financial/transactions/{id}',
    summary: 'Update financial transaction',
    description: 'Updates one transaction id with partial payload.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam, body: { schema: UpdateTransactionBody } },
    responses: {
      200: { description: 'Transaction updated.', schema: ApiSuccess },
      400: { description: 'Invalid transaction id or payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'financial:update permission denied.', schema: ApiError },
      404: { description: 'Transaction not found.', schema: ApiError },
      500: { description: 'Unexpected transaction update failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'financial', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices',
    summary: 'List invoices',
    description: 'Lists invoices with pagination, filter query keys, and include flags.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: InvoiceListQuery },
    responses: {
      200: { description: 'Paginated invoices returned.', schema: ApiPaginated },
      400: { description: 'Invalid list query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected invoice list failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices',
    summary: 'Create invoice',
    description: 'Creates a draft invoice. Header totals are derived from the items; lifecycle, credit and provenance fields are owned by dedicated commands and rejected when set.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceCreateBody } },
    responses: {
      201: { description: 'Invoice created.', schema: ApiSuccess },
      400: { description: 'Invalid invoice payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:create permission denied.', schema: ApiError },
      500: { description: 'Unexpected invoice creation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/analytics',
    summary: 'Get invoice analytics',
    description: 'Returns aggregate analytics for invoice states and amounts over optional from/to range.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: InvoiceListQuery },
    responses: {
      200: { description: 'Invoice analytics returned.', schema: ApiSuccess },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:analytics permission denied.', schema: ApiError },
      500: { description: 'Unexpected analytics failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'analytics' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/bulk',
    summary: 'Bulk update invoice status',
    description: 'Bulk status transition route using bulkInvoiceStatusUpdateSchema. Only metadata transitions are applied; paid, cancelled and finalize transitions are reported as per-invoice errors naming the dedicated command. finalized_at is not accepted.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceBulkStatusBody } },
    responses: {
      200: { description: 'Bulk status update completed.', schema: ApiSuccess },
      400: { description: 'Invalid bulk status payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:bulk_update permission denied.', schema: ApiError },
      500: { description: 'Unexpected bulk status failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'bulk_update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/bulk/credit',
    summary: 'Bulk apply invoice credits',
    description: 'Applies the same credit amount to each listed invoice; response includes successes and per-invoice errors.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceBulkCreditBody } },
    responses: {
      200: { description: 'Bulk credit operation completed.', schema: ApiSuccess },
      400: { description: 'Invalid bulk credit payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:bulk_credit permission denied.', schema: ApiError },
      500: { description: 'Unexpected bulk credit failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'bulk_credit' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/bulk/delete',
    summary: 'Bulk delete invoices',
    description: 'Deletes multiple invoice records in one request.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceBulkDeleteBody } },
    responses: {
      200: { description: 'Bulk delete completed.', schema: ApiSuccess },
      400: { description: 'Invalid bulk delete payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:bulk_delete permission denied.', schema: ApiError },
      500: { description: 'Unexpected bulk delete failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'bulk_delete' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/bulk/send',
    summary: 'Bulk send invoices',
    description: 'Enqueues or executes invoice send for multiple invoice IDs.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceBulkSendBody } },
    responses: {
      200: { description: 'Bulk send completed.', schema: ApiSuccess },
      400: { description: 'Invalid bulk send payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:bulk_send permission denied.', schema: ApiError },
      500: { description: 'Unexpected bulk send failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'bulk_send' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/export',
    summary: 'Export invoices',
    description: 'Exports invoice data. format=csv returns text/csv attachment; default is JSON success envelope.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: InvoiceListQuery },
    responses: {
      200: { description: 'Invoice export returned.', schema: ApiSuccess },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected export failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'invoice',
      'x-rbac-action': 'read',
      'x-alt-response-content-type': 'text/csv',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/billable-periods',
    summary: 'List billable periods',
    description: `Lists the uninvoiced periods of one client, one entry per invoice: a client with several separately billing profiles gets one entry per profile and window, each with its own lines. Post an entry's selector_inputs unchanged to /api/v1/invoices/preview and then /api/v1/invoices/generate. ${DRAFT_CONTRACT_NOTE} meta.blocked_periods lists periods that are missing from the billing schedule and hold up the invoices of the same window until the schedule is rebuilt. A client the caller may not see is answered with 404.`,
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('BillablePeriodsQuery', billablePeriodsQuerySchema) },
    responses: {
      200: {
        description: 'Billable periods, latest window first.',
        schema: registry.registerSchema('BillablePeriodsResponse', zOpenApi.object({
          data: zOpenApi.array(registry.registerSchema('BillablePeriod', billablePeriodResponseSchema)),
          pagination: zOpenApi.object({
            page: zOpenApi.number().int(),
            limit: zOpenApi.number().int(),
            total: zOpenApi.number().int(),
            totalPages: zOpenApi.number().int(),
            hasNext: zOpenApi.boolean(),
            hasPrev: zOpenApi.boolean(),
          }),
          meta: zOpenApi.object({
            blocked_periods: zOpenApi.array(registry.registerSchema('BillablePeriodGap', billablePeriodGapSchema)),
          }),
        })),
      },
      400: { description: 'client_id is missing, or a parameter is invalid or unknown.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'billing:read permission denied.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected listing failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'billing', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/generate',
    summary: 'Generate recurring invoice',
    description: 'Generates one draft invoice from selector_input (one obligation) or selector_inputs (all obligations of one GET /api/v1/invoices/billable-periods entry). For kind client_cadence_window the executionWindow must carry scheduleKey and periodKey. Obligations of different billing profiles cannot share an invoice: such a selection is refused with 400.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceSelectorBody } },
    responses: {
      201: { description: 'Invoice generated.', schema: ApiSuccess },
      400: { description: 'Invalid selector payload, or the selection combines different billing profiles or invoice windows.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:create permission denied.', schema: ApiError },
      409: { description: 'Nothing to bill, the period is already invoiced, or something blocks it (approval, PO number, billing email).', schema: ApiError },
      500: { description: 'Unexpected generation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/manual',
    summary: 'Create manual invoice',
    description: 'Creates a manual invoice using clientId + items payload.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceManualBody } },
    responses: {
      201: { description: 'Manual invoice created.', schema: ApiSuccess },
      400: { description: 'Invalid manual invoice payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:create permission denied.', schema: ApiError },
      500: { description: 'Unexpected manual invoice failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/preview',
    summary: 'Preview recurring invoice',
    description: `Calculates one invoice without storing it, from selector_input or selector_inputs as in POST /api/v1/invoices/generate. The answer names the billing profile the invoice would be issued for in billing_profile. A selection that cannot be invoiced answers 200 with success false and the reason in error; selector_inputs that combine different billing profiles answer 400. ${DRAFT_CONTRACT_NOTE}`,
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceSelectorBody } },
    responses: {
      200: { description: 'Invoice preview returned.', schema: ApiSuccess },
      400: { description: 'Invalid selector payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected preview failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/recurring',
    summary: 'List recurring invoice templates',
    description: 'Current implementation returns an empty list placeholder (TODO in ApiInvoiceController.listRecurringTemplates).',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Recurring template list returned (currently empty).', schema: ApiSuccess },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:recurring permission denied.', schema: ApiError },
      500: { description: 'Unexpected recurring template list failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'invoice',
      'x-rbac-action': 'recurring',
      'x-implementation-gap': 'Returns [] placeholder.',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/recurring',
    summary: 'Create recurring invoice template',
    description: 'Creates a recurring template used for scheduled invoice generation.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: InvoiceRecurringCreateBody } },
    responses: {
      201: { description: 'Recurring template created.', schema: ApiSuccess },
      400: { description: 'Invalid recurring template payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:recurring permission denied.', schema: ApiError },
      500: { description: 'Unexpected recurring template creation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'recurring' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/invoices/recurring/{id}',
    summary: 'Update recurring invoice template',
    description: 'Current implementation echoes payload and id without persistence (TODO in ApiInvoiceController.updateRecurringTemplate).',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam, body: { schema: InvoiceRecurringCreateBody.partial() } },
    responses: {
      200: { description: 'Recurring template update response returned.', schema: ApiSuccess },
      400: { description: 'Invalid id or payload.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:recurring permission denied.', schema: ApiError },
      500: { description: 'Unexpected recurring template update failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'invoice',
      'x-rbac-action': 'recurring',
      'x-implementation-gap': 'Update is TODO; response is synthetic.',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/invoices/recurring/{id}',
    summary: 'Delete recurring invoice template',
    description: 'Current implementation is TODO and returns 204 without delete persistence.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      204: { description: 'Recurring template deleted (current TODO stub response).', emptyBody: true },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:recurring permission denied.', schema: ApiError },
      500: { description: 'Unexpected recurring template delete failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'invoice',
      'x-rbac-action': 'recurring',
      'x-implementation-gap': 'Delete is TODO; returns 204 directly.',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/search',
    summary: 'Search invoices',
    description: 'Searches invoices by free-text q with paginated response.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: InvoiceListQuery },
    responses: {
      200: { description: 'Search results returned.', schema: ApiPaginated },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      500: { description: 'Unexpected search failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  const invoiceByIdBaseRoutes: Array<[string, string, string, string, any?, number?]> = [
    ['get', '/api/v1/invoices/{id}', 'Get invoice by id', 'Returns one invoice with optional include flags.', undefined, 200],
    ['put', '/api/v1/invoices/{id}', 'Update invoice', 'Updates editable billing terms only (payment_term_id, due_date_overridden, payment_method, billing_profile_id, due_date, invoice_date, items, tax_source). Status, client, totals, credits and other lifecycle fields are rejected with 400; use the finalize, send and payment endpoints (or the bulk status operation for void) instead.', InvoiceUpdateBody, 200],
    ['delete', '/api/v1/invoices/{id}', 'Delete invoice', 'Deletes an unfinalized draft invoice without recorded payments. Void an exported invoice. If an export is being prepared, wait for it to finish before retrying.', undefined, 204],
  ];

  for (const [method, path, summary, description, bodySchema, successStatus] of invoiceByIdBaseRoutes) {
    const additionalResponses: Record<number, ApiResponseSpec> = method === 'delete' ? {
      409: { description: 'Deletion blocked because the invoice is exported, an export is in progress, or another invoice rule prevents deletion. The response includes the refusal message.', schema: ApiError },
    } : {};
    registry.registerRoute({
      method: method as 'get' | 'put' | 'delete',
      path,
      summary,
      description,
      tags: [invoiceTag],
      security: [{ ApiKeyAuth: [] }],
      request: {
        params: UuidIdParam,
        ...(method === 'get' ? { query: InvoiceListQuery } : {}),
        ...(bodySchema ? { body: { schema: bodySchema } } : {}),
      },
      responses: {
        [successStatus || 200]: successStatus === 204 ? { description: 'Invoice deleted.', emptyBody: true } : { description: 'Invoice operation succeeded.', schema: ApiSuccess },
        400: { description: 'Invalid id or payload.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: `invoice:${method === 'get' ? 'read' : method === 'put' ? 'update' : 'delete'} permission denied.`, schema: ApiError },
        404: { description: 'Invoice not found.', schema: ApiError },
        ...additionalResponses,
        500: { description: 'Unexpected invoice operation failure.', schema: ApiError },
      },
      extensions: {
        ...commonExtensions,
        'x-rbac-resource': 'invoice',
        'x-rbac-action': method === 'get' ? 'read' : method === 'put' ? 'update' : 'delete',
      },
      edition: 'both',
    });
  }

  const invoiceActionRoutes: Array<[string, string, string, string, any | undefined, any | undefined, string]> = [
    ['post', '/api/v1/invoices/{id}/approve', 'Approve invoice', 'Approves one invoice; optional execution_id query is forwarded to workflow context.', undefined, ExecutionIdQuery, 'approve'],
    ['post', '/api/v1/invoices/{id}/credit', 'Apply credit to invoice', 'Applies credit amount to one invoice.', InvoiceCreditBody, undefined, 'credit'],
    ['post', '/api/v1/invoices/{id}/duplicate', 'Duplicate invoice', 'Clones an invoice into a new draft/manual invoice.', undefined, undefined, 'create'],
    ['post', '/api/v1/invoices/{id}/finalize', 'Finalize invoice', 'Finalizes one invoice. invoice_id is path-derived and merged into finalize schema.', InvoiceFinalizeBody, undefined, 'finalize'],
    ['post', '/api/v1/invoices/{id}/payment', 'Record invoice payment', 'Records payment for one invoice.', InvoicePaymentBody, undefined, 'payment'],
    ['post', '/api/v1/invoices/{id}/reject', 'Reject invoice', 'Rejects one invoice. Optional reason/execution_id come from query string.', undefined, ExecutionIdQuery, 'reject'],
    ['post', '/api/v1/invoices/{id}/send', 'Send invoice', 'Sends a finalized invoice to the supplied recipients. Drafts must be finalized first. Retry with the same recipient list, email options and delivery ID. When delivery_id is omitted, an identical request for the same invoice is treated as a retry. Use a fresh UUID for an intentional resend.', InvoiceSendBody, undefined, 'send'],
    ['post', '/api/v1/invoices/{id}/tax', 'Calculate invoice tax', 'Calculates tax for invoice context; uses billing permission gate.', InvoiceTaxBody, undefined, 'billing'],
  ];

  for (const [method, path, summary, description, bodySchema, querySchema, action] of invoiceActionRoutes) {
    const deliveryResponses: Record<number, ApiResponseSpec> = action === 'send' ? {
      409: { description: 'The invoice is ineligible or delivery is incomplete. For an incomplete delivery, error.details gives delivery_id plus delivered, outstanding, retryable and unconfirmed recipient lists. Unconfirmed recipients require reconciliation before resending.', schema: ApiError },
    } : {};
    registry.registerRoute({
      method: method as 'post',
      path,
      summary,
      description,
      tags: [invoiceTag],
      security: [{ ApiKeyAuth: [] }],
      request: {
        params: UuidIdParam,
        ...(bodySchema ? { body: { schema: bodySchema } } : {}),
        ...(querySchema ? { query: querySchema } : {}),
      },
      responses: {
        200: { description: 'Invoice action succeeded.', schema: ApiSuccess },
        201: { description: 'Invoice action created a new invoice resource.', schema: ApiSuccess },
        400: { description: 'Invalid request payload or query.', schema: ApiError },
        401: { description: 'API key missing/invalid.', schema: ApiError },
        403: { description: `invoice:${action} permission denied.`, schema: ApiError },
        404: { description: 'Invoice not found.', schema: ApiError },
        ...deliveryResponses,
        500: { description: 'Unexpected invoice action failure.', schema: ApiError },
      },
      extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': action },
      edition: 'both',
    });
  }

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/{id}/items',
    summary: 'List invoice items',
    description: 'Returns invoice_charges array for one invoice id.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: { description: 'Invoice item list returned.', schema: ApiSuccess },
      400: { description: 'Invalid invoice id.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      404: { description: 'Invoice not found.', schema: ApiError },
      500: { description: 'Unexpected list-items failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/{id}/transactions',
    summary: 'List invoice transactions',
    description: 'Returns transactions array for one invoice id.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: { description: 'Invoice transactions returned.', schema: ApiSuccess },
      400: { description: 'Invalid invoice id.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      404: { description: 'Invoice not found.', schema: ApiError },
      500: { description: 'Unexpected list-transactions failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/{id}/history',
    summary: 'Get invoice lifecycle history',
    description: 'Returns the audit trail (invoice_finalized, invoice_unfinalized, invoice_deleted, invoice_tax_refreshed_external) for one invoice id, oldest first. Each entry has the acting user, timestamp and before/after status and finalized_at; an invoice_tax_refreshed_external entry also has tax_change (adapterType, fromTax, toTax in minor units, currencyCode, source).',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: { description: 'Invoice history returned.', schema: ApiSuccess },
      400: { description: 'Invalid invoice id.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      404: { description: 'Invoice not found.', schema: ApiError },
      500: { description: 'Unexpected history failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/invoices/{id}/pdf',
    summary: 'Generate and download invoice PDF',
    description: 'Generates the invoice PDF and returns the raw PDF file as an application/pdf attachment.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: {
        description: 'PDF file returned as an application/pdf attachment.',
        contentType: 'application/pdf',
        schema: InvoicePdfBinary,
      },
      400: { description: 'Invalid invoice id.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      404: { description: 'Invoice not found.', schema: ApiError },
      500: { description: 'Unexpected PDF generation failure.', schema: ApiError },
    },
    extensions: { ...commonExtensions, 'x-rbac-resource': 'invoice', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/invoices/{id}/pdf',
    summary: 'Download invoice PDF',
    description: 'Generates (when needed) and returns the invoice PDF as a raw application/pdf attachment.',
    tags: [invoiceTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: UuidIdParam },
    responses: {
      200: {
        description: 'PDF file returned as an application/pdf attachment.',
        contentType: 'application/pdf',
        schema: InvoicePdfBinary,
      },
      400: { description: 'Invalid invoice id.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
      403: { description: 'invoice:read permission denied.', schema: ApiError },
      404: { description: 'Invoice not found.', schema: ApiError },
      500: { description: 'Unexpected PDF download failure.', schema: ApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-rbac-resource': 'invoice',
      'x-rbac-action': 'read',
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/financial',
    summary: 'Financial API namespace root',
    description: 'Namespace root with no resource of its own — it returns 404. Use the financial sub-resources instead: /api/v1/financial/invoices, /api/v1/financial/transactions, /api/v1/financial/credits, /api/v1/financial/bulk/{invoices,transactions,credits}, and /api/v1/billing-analytics/overview.',
    tags: [financialTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      404: { description: 'Always — this root has no resource; call a sub-resource path.', schema: ApiError },
      401: { description: 'API key missing/invalid.', schema: ApiError },
    },
    extensions: { 'x-namespace-root': true },
    edition: 'both',
  });
}
