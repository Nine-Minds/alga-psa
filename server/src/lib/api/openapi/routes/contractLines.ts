import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import { LINE_BILLING_PROFILE_DESCRIPTION } from '../../schemas/contractLineSchemas';

export function registerContractLineRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Contract Lines';

  const PlanType = zOpenApi.enum(['Fixed', 'Hourly', 'Usage']);
  const BillingFrequency = zOpenApi.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']);
  const ConfigurationType = zOpenApi.enum(['Fixed', 'Hourly', 'Usage', 'Bucket']);

  const ContractLineIdParam = registry.registerSchema(
    'ContractLineIdParam',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Contract line UUID from contract_lines.contract_line_id.'),
    }),
  );

  const ContractLineServiceParam = registry.registerSchema(
    'ContractLineServiceParam',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Contract line UUID from contract_lines.contract_line_id.'),
      serviceId: zOpenApi.string().guid().describe('Service UUID from service_catalog.service_id.'),
    }),
  );

  const ContractLineTemplateParam = registry.registerSchema(
    'ContractLineTemplateParam',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Template UUID: a Contract Line Preset, contract_line_presets.preset_id.'),
    }),
  );

  const ContractLineListQuery = registry.registerSchema(
    'ContractLineListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      search: zOpenApi.string().optional(),
      created_from: zOpenApi.string().datetime().optional(),
      created_to: zOpenApi.string().datetime().optional(),
      updated_from: zOpenApi.string().datetime().optional(),
      updated_to: zOpenApi.string().datetime().optional(),
      contract_line_name: zOpenApi.string().optional(),
      contract_line_type: PlanType.optional(),
      billing_frequency: BillingFrequency.optional(),
      is_custom: zOpenApi.enum(['true', 'false']).optional(),
      is_active: zOpenApi.enum(['true', 'false']).optional(),
      service_category: zOpenApi.string().optional(),
      has_services: zOpenApi.enum(['true', 'false']).optional(),
      clients_count_min: zOpenApi.string().optional(),
      clients_count_max: zOpenApi.string().optional(),
      revenue_min: zOpenApi.string().optional(),
      revenue_max: zOpenApi.string().optional(),
      include_services: zOpenApi.enum(['true', 'false']).optional().describe('Controller-level include flag parsed directly from query string.'),
      include_usage: zOpenApi.enum(['true', 'false']).optional().describe('Controller-level include flag parsed directly from query string.'),
      include_clients: zOpenApi.enum(['true', 'false']).optional().describe('Controller-level include flag parsed directly from query string.'),
    }),
  );

  const UsageMetricsQuery = registry.registerSchema(
    'ContractLineUsageMetricsQuery',
    zOpenApi.object({
      period_start: zOpenApi.string().datetime().optional().describe('Start of the window, inclusive. Defaults to 30 days before period_end.'),
      period_end: zOpenApi.string().datetime().optional().describe('End of the window, exclusive. Defaults to now. Must be after period_start.'),
    }),
  );

  const LineBillingProfile = zOpenApi.string().guid().nullable().optional();

  const ContractLineBody = registry.registerSchema(
    'ContractLineBody',
    zOpenApi.object({
      contract_line_name: zOpenApi.string().min(1).max(255),
      invoice_line_description: zOpenApi.string().max(500).nullable().optional()
        .describe('Invoice title for a Fixed line (the bundle row title); falls back to the line name when null.'),
      invoice_line_subtitle: zOpenApi.string().max(500).nullable().optional()
        .describe('Muted second line under a Fixed bundle title on invoices; null = none.'),
      billing_frequency: BillingFrequency,
      is_custom: zOpenApi.boolean().optional(),
      service_category: zOpenApi.string().optional(),
      contract_line_type: PlanType,
      cadence_owner: zOpenApi.enum(['client', 'contract']).optional(),
      hourly_rate: zOpenApi.number().min(0).optional(),
      minimum_billable_time: zOpenApi.number().int().min(0).optional()
        .describe('Contract-line minimum billable whole minutes for Hourly lines; 0 = no minimum.'),
      round_up_to_nearest: zOpenApi.number().int().min(0).optional()
        .describe('Contract-line round-up interval in whole minutes for Hourly lines; 0 = no rounding.'),
      enable_overtime: zOpenApi.boolean().optional(),
      overtime_rate: zOpenApi.number().min(0).optional(),
      overtime_threshold: zOpenApi.number().min(0).optional(),
      enable_after_hours_rate: zOpenApi.boolean().optional(),
      after_hours_multiplier: zOpenApi.number().min(0).optional(),
      is_active: zOpenApi.boolean().optional(),
      features: zOpenApi.array(zOpenApi.string()).optional(),
      location_id: zOpenApi.string().guid().nullable().optional(),
      billing_profile_id: LineBillingProfile
        .describe(`${LINE_BILLING_PROFILE_DESCRIPTION} A line created here is on no contract yet, so only null is accepted: name the profile when the line is attached to a contract, or update the line afterwards.`),
    }),
  );

  const UpdateContractLineBody = registry.registerSchema('UpdateContractLineBody', ContractLineBody.partial().extend({
    billing_profile_id: LineBillingProfile
      .describe(`${LINE_BILLING_PROFILE_DESCRIPTION} Sending null clears the line's own assignment; leaving the field out keeps it.`),
  }));

  const FixedConfigBody = registry.registerSchema(
    'ContractLineFixedConfigBody',
    zOpenApi.object({
      base_rate: zOpenApi.number().min(0).optional(),
      enable_proration: zOpenApi.boolean().optional(),
      billing_cycle_alignment: zOpenApi.enum(['start', 'end', 'prorated']).optional(),
    }),
  );

  const AddServiceBody = registry.registerSchema(
    'ContractLineAddServiceBody',
    zOpenApi.object({
      service_id: zOpenApi.string().guid(),
      quantity: zOpenApi.number().min(0).optional().describe('Seat/unit count. Must be at least 1 for a bundle service; zero or more (whole number) when type_config.pricing_basis is "unit" (zero bills zero).'),
      custom_rate: zOpenApi.number().min(0).optional(),
      configuration_type: ConfigurationType.optional(),
      type_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional().describe('Type-specific configuration. For a Fixed service, set pricing_basis to "unit" to bill quantity x base_rate every period (base_rate is the unit rate in minor units of the contract currency; omit or null to follow the catalog price in the contract currency). The default "bundle" keeps the line total authoritative. Per-unit pricing is not available for products or non-Fixed lines.'),
    }),
  );

  const UpdateServiceBody = registry.registerSchema(
    'ContractLineUpdateServiceBody',
    zOpenApi.object({
      quantity: zOpenApi.number().min(0).optional().describe('New seat/unit count (zero or more, whole number, for a per-unit service; at least 1 for a bundle service). On a per-unit service the change is scheduled as a dated revision effective at the next unbilled period boundary; already-invoiced periods keep their price.'),
      custom_rate: zOpenApi.number().min(0).optional(),
      type_config: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional().describe('For a per-unit Fixed service, base_rate is the new unit rate (scheduled like a quantity change). pricing_basis may be sent only if it equals the stored basis; it cannot be changed after the service is added.'),
      rate_tiers: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())).optional(),
      user_type_rates: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())).optional(),
      allow_mid_period: zOpenApi.boolean().optional().describe('Opt in to a dated, quantity-only mid-period true-up. Requires quantity and mid_period_effective_date; price fields are rejected.'),
      mid_period_effective_date: zOpenApi.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD date inside an unbilled service period on which the new quantity takes effect. One prorated charge or credit covers the date through period end; the standing quantity changes at period end.'),
      effective_period_start: zOpenApi.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Optional YYYY-MM-DD boundary guard: the end of the period containing mid_period_effective_date. A different value is rejected with MID_PERIOD_BOUNDARY_MISMATCH.'),
      expected_version: zOpenApi.number().int().min(1).optional().describe('Version of the existing revision at this boundary to replace. Required to replace a different change; stale values return REVISION_VERSION_CONFLICT.'),
      idempotency_key: zOpenApi.string().min(1).max(255).optional().describe('Retry key. Same key and same request returns 200 with replayed=true and no new charge; same key with a different request returns 409 IDEMPOTENCY_KEY_REUSED.'),
    }),
  );

  const ActivationBody = registry.registerSchema(
    'ContractLineActivationBody',
    zOpenApi.object({
      is_active: zOpenApi.boolean(),
      effective_date: zOpenApi.string().datetime().optional(),
      reason: zOpenApi.string().optional(),
      notify_clients: zOpenApi.boolean().optional(),
    }),
  );

  const CopyContractLineBody = registry.registerSchema(
    'CopyContractLineBody',
    zOpenApi.object({
      source_contract_line_id: zOpenApi.string().guid().describe('Used by service; path id is currently ignored.'),
      new_contract_line_name: zOpenApi.string().min(1).max(255),
      copy_services: zOpenApi.boolean().optional(),
      copy_configurations: zOpenApi.boolean().optional(),
      modify_rates: zOpenApi
        .object({
          percentage_change: zOpenApi.number().optional(),
          fixed_adjustment: zOpenApi.number().optional(),
        })
        .optional(),
      // Copying a line that invoices on the client billing schedule at a
      // frequency the client's cycle does not match authors that frequency
      // again, and the engine would charge its full rate every client period.
      // Such a copy needs an explicit answer; omitting it is a 400 describing
      // both options.
      divergent_frequency_resolution: zOpenApi
        .enum(['contract-cadence', 'client-period'])
        .optional(),
      billing_profile_id: LineBillingProfile
        .describe(`${LINE_BILLING_PROFILE_DESCRIPTION} Leave the field out to keep the source line's profile; null leaves the copy unassigned.`),
    }),
  );

  const BulkCreateContractLinesBody = registry.registerSchema(
    'BulkCreateContractLinesBody',
    zOpenApi.object({
      plans: zOpenApi.array(ContractLineBody).min(1).max(50),
    }),
  );

  const BulkUpdateContractLinesBody = registry.registerSchema(
    'BulkUpdateContractLinesBody',
    zOpenApi.object({
      plans: zOpenApi
        .array(
          zOpenApi.object({
            contract_line_id: zOpenApi.string().guid(),
            data: UpdateContractLineBody,
          }),
        )
        .min(1)
        .max(50),
    }),
  );

  const BulkDeleteContractLinesBody = registry.registerSchema(
    'BulkDeleteContractLinesBody',
    zOpenApi.object({
      contract_line_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(50),
    }),
  );

  const BulkDeleteContractLinesQuery = registry.registerSchema(
    'BulkDeleteContractLinesQuery',
    zOpenApi.object({
      contract_line_ids: zOpenApi.string().optional().describe('Comma-separated contract line UUIDs. DELETE-only alternative to the request body, for clients that cannot send a body on DELETE.'),
    }),
  );

  const BulkAddServicesBody = registry.registerSchema(
    'BulkAddServicesBody',
    zOpenApi.object({
      contract_line_id: zOpenApi.string().guid(),
      services: zOpenApi.array(AddServiceBody).min(1).max(20),
    }),
  );

  const BulkRemoveServicesBody = registry.registerSchema(
    'BulkRemoveServicesBody',
    zOpenApi.object({
      contract_line_id: zOpenApi.string().guid(),
      service_ids: zOpenApi.array(zOpenApi.string().guid()).min(1).max(20),
    }),
  );

  const BulkRemoveServicesQuery = registry.registerSchema(
    'BulkRemoveServicesQuery',
    zOpenApi.object({
      contract_line_id: zOpenApi.string().guid().optional().describe('Contract line UUID. DELETE-only alternative to the request body.'),
      service_ids: zOpenApi.string().optional().describe('Comma-separated service UUIDs. DELETE-only alternative to the request body, for clients that cannot send a body on DELETE.'),
    }),
  );

  const CreateTemplateBody = registry.registerSchema(
    'CreateContractLineTemplateBody',
    zOpenApi.object({
      template_name: zOpenApi.string().min(1).max(255),
      contract_line_type: PlanType,
      billing_frequency: BillingFrequency,
      base_rate: zOpenApi.number().int().min(0).optional().describe('Recurring rate in minor units (cents). Fixed templates only.'),
      default_services: zOpenApi
        .array(
          zOpenApi.object({
            service_id: zOpenApi.string().guid(),
            configuration_type: ConfigurationType.optional().describe('Optional; must equal contract_line_type when sent.'),
            default_rate: zOpenApi.number().int().min(0).optional().describe('Rate in minor units (cents). Required on Hourly templates; otherwise omit it to follow the catalog price.'),
            quantity: zOpenApi.number().int().min(1).optional(),
          }),
        )
        .optional()
        .describe('Each service can be listed once.'),
    }),
  );

  const CreateFromTemplateBody = registry.registerSchema(
    'CreateContractLineFromTemplateBody',
    zOpenApi.object({
      template_id: zOpenApi.string().guid().optional().describe('Optional; the template id is taken from the path {id} and overrides this field when both are present.'),
      contract_id: zOpenApi.string().guid().describe('Client contract the new line is added to, from contracts.contract_id. Contract templates are refused.'),
      contract_line_name: zOpenApi.string().min(1).max(255).optional().describe('Defaults to the template name.'),
      modify_rates: zOpenApi
        .object({
          percentage_change: zOpenApi.number().optional(),
          fixed_adjustment: zOpenApi.number().optional(),
        })
        .optional()
        .describe('Adjusts the base rate and the service rates stored on the template, percentage first. Bucket overage rates and prepaid block prices are copied unchanged, and a rate that follows the catalog keeps following it.'),
      override_services: zOpenApi
        .array(
          zOpenApi.object({
            service_id: zOpenApi.string().guid(),
            custom_rate: zOpenApi.number().min(0).optional().describe('Used as sent; modify_rates does not apply to it.'),
            quantity: zOpenApi.number().int().min(1).optional(),
          }),
        )
        .optional()
        .describe('Services must be on the template; each can be listed once.'),
      divergent_frequency_resolution: zOpenApi
        .enum(['contract-cadence', 'client-period'])
        .optional()
        .describe('Required when the template invoices on the client billing schedule at a frequency other than the billing cycle the line would bill on.'),
      billing_profile_id: LineBillingProfile.describe(LINE_BILLING_PROFILE_DESCRIPTION),
    }),
  );

  const ContractLineApiSuccess = registry.registerSchema(
    'ContractLineApiSuccess',
    zOpenApi.object({
      success: zOpenApi.literal(true),
      data: zOpenApi.union([
        zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
        zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())),
      ]),
      meta: zOpenApi
        .object({
          timestamp: zOpenApi.string().datetime(),
          version: zOpenApi.string(),
        })
        .passthrough()
        .optional(),
    }),
  );

  const responseMeta = zOpenApi
    .object({ timestamp: zOpenApi.string().datetime(), version: zOpenApi.string() })
    .passthrough()
    .optional();

  const UsageMetricsResponse = registry.registerSchema(
    'ContractLineUsageMetricsResponse',
    zOpenApi.object({
      success: zOpenApi.literal(true),
      data: zOpenApi.object({
        period_start: zOpenApi.string().datetime(),
        period_end: zOpenApi.string().datetime(),
        billable_usage: zOpenApi.number().describe('Billable minutes of the time entries logged against the line that start in the window.'),
        usage_by_service: zOpenApi.record(zOpenApi.string(), zOpenApi.number()).describe('billable_usage by service_id.'),
        usage_by_user: zOpenApi.record(zOpenApi.string(), zOpenApi.number()).describe('billable_usage by user_id.'),
        bucket_minutes_used: zOpenApi.number().describe('Minutes used from the buckets of hours of this line, for usage periods that start in the window. Overlaps billable_usage; do not add the two.'),
        overage_usage: zOpenApi.number().describe('Minutes used beyond the included hours of those buckets.'),
      }),
      meta: responseMeta,
    }),
  );

  const TemplateResponse = registry.registerSchema(
    'ContractLineTemplateResponse',
    zOpenApi.object({
      success: zOpenApi.literal(true),
      data: zOpenApi.object({
        template_id: zOpenApi.string().guid(),
        template_name: zOpenApi.string(),
        contract_line_type: PlanType,
        billing_frequency: BillingFrequency,
        base_rate: zOpenApi.number().nullable(),
        default_services: zOpenApi.array(
          zOpenApi.object({
            service_id: zOpenApi.string().guid(),
            service_name: zOpenApi.string(),
            configuration_type: ConfigurationType,
            default_rate: zOpenApi.number().nullable(),
            quantity: zOpenApi.number().nullable(),
          }),
        ),
        created_at: zOpenApi.string().datetime(),
        updated_at: zOpenApi.string().datetime(),
        tenant: zOpenApi.string().guid(),
      }),
      meta: responseMeta,
    }),
  );

  const ContractLineApiError = registry.registerSchema(
    'ContractLineApiError',
    zOpenApi.object({
      success: zOpenApi.literal(false),
      error: zOpenApi.object({
        message: zOpenApi.string(),
        code: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
      meta: zOpenApi
        .object({
          timestamp: zOpenApi.string().datetime(),
          version: zOpenApi.string(),
        })
        .optional(),
    }),
  );

  // Errors raised with an explicit status (CodedApiError, e.g. mid-period codes) go through
  // handleApiError as { error: { code, message, details } } with no `success` wrapper.
  const ContractLineCodedError = zOpenApi.object({
    error: zOpenApi.object({
      code: zOpenApi.string(),
      message: zOpenApi.string(),
      details: zOpenApi.unknown().optional(),
    }),
  });

  const DEACTIVATION_CONFLICT =
    'The contract line cannot be deactivated. error.details.reason is INVOICED_THROUGH, UNBILLED_PERIODS, ACTIVE_BUCKET_USAGE or SHARED_BY_ASSIGNMENTS, as for DELETE /api/v1/client-contract-lines/{id}.';

  const commonExtensions = {
    'x-tenant-scoped': true,
    'x-auth-source': 'middleware API-key presence + request context requirement in controller',
    'x-request-context-required': true,
    'x-request-context-wiring-gap': true,
  };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines',
    summary: 'List contract lines',
    description:
      'Lists non-template contract lines with pagination/filtering and optional include flags (shadow rows belonging to contract_template_lines are excluded; use GET /api/v1/contract-templates instead). Authenticated and tenant-scoped via withApiKeyRouteAuth. Query parsing/validation uses contractLineListQuerySchema, then listWithOptions reads from contract_lines for the tenant context. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ContractLineListQuery },
    responses: {
      200: { description: 'Contract lines returned.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid query parameters.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines',
    summary: 'Create contract line',
    description: 'Creates a contract line row in contract_lines, on no contract: a non-null billing_profile_id is refused (400) because the line has no client yet. Validation uses createContractLineSchema (including overtime/after-hours constraints). ID is generated by service with uuidv4. Route currently relies on request context presence and can fail when context is unavailable. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: ContractLineBody } },
    responses: {
      201: { description: 'Contract line created.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-id-provenance': { contract_line_id: 'contract_lines.contract_line_id (uuidv4)' },
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}',
    summary: 'Get contract line',
    description: 'Returns one non-template contract line by contract_line_id, including its billing_profile_id (null when the line has no profile of its own) and optional related data through include query flags. Template line IDs are rejected with 409 directing callers to /api/v1/contract-templates/{templateId}/lines/{templateLineId}. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam },
    responses: {
      200: { description: 'Contract line returned.', schema: ContractLineApiSuccess },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      404: { description: 'Contract line not found.', schema: ContractLineApiError },
      409: { description: 'Target ID belongs to a contract template line; use /api/v1/contract-templates/{templateId}/lines/{templateLineId}.', schema: ContractLineApiError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/{id}',
    summary: 'Update contract line',
    description:
      'Updates a non-template contract line by contract_line_id using updateContractLineSchema validation (template line IDs are rejected with 409 directing callers to /api/v1/contract-templates/{templateId}/lines/{templateLineId}). '
      + 'A line that invoices on the client billing schedule (cadence_owner `client`) is billed once per '
      + 'period of the billing cycle of the profile that invoices it (its own profile when that one has bills_separately, '
      + 'otherwise the client default profile), or of the client billing cycle when that profile sets none. '
      + 'Its billing_frequency is never read, so a request that SETS a billing_frequency other '
      + 'than that cycle — or switches cadence_owner to `client` while a divergent frequency '
      + 'is stored — is refused with 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED`. Previously such a value was accepted '
      + 'and silently ignored by the billing engine. A request that repeats the stored values of an existing '
      + 'divergent line, or that changes unrelated fields, still succeeds and leaves billing_frequency untouched. '
      + 'Sending billing_profile_id assigns the line to a billing profile and null clears the assignment; the caller '
      + 'needs access to the client that owns the contract. '
      + 'If the new profile bills on another cycle, the stored billing_frequency of a client-cadence line follows it; '
      + 'a different billing_frequency in the same request is refused with the same 400. With `cadence_owner: contract` '
      + 'in the same request, the line keeps the billing_frequency sent, or its stored one when none is sent. '
      + 'Changing is_active updates the invoicing schedule, and can be refused (409), the same way as PUT /api/v1/contract-lines/{id}/activation. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, body: { schema: UpdateContractLineBody } },
    responses: {
      200: { description: 'Contract line updated.', schema: ContractLineApiSuccess },
      400: {
        description:
          'Invalid request payload, or `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED`: error.code is that value, error.message '
          + 'names the billing cycle the line bills on and the requested frequency, and error.details carries authoredFrequency, '
          + 'clientBillingCycle, contractCadenceSupported, choiceRequired and resolutions '
          + '(`["contract-cadence","client-period"]`, or `["client-period"]` alone when the contract cadence cannot bill '
          + 'the requested frequency). Nothing is written.',
        schema: ContractLineApiError,
      },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      409: { description: `Target ID belongs to a contract template line, or: ${DEACTIVATION_CONFLICT}`, schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contract-lines/{id}',
    summary: 'Delete contract line',
    description: 'Deletes a contract line after dependency checks (in-use checks, service cleanup, contract detach). Requires billing:delete.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam },
    responses: {
      204: { description: 'Deletion processed.', emptyBody: true },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:delete is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or delete blocked by dependency rules.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-returns-json-with-204-currently': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/bulk',
    summary: 'Bulk create contract lines',
    description: 'Alias route to bulkCreateContractLines; creates multiple contract lines from `plans` array. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkCreateContractLinesBody } },
    responses: {
      201: { description: 'Bulk create completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/bulk',
    summary: 'Bulk update contract lines',
    description: 'Alias route to bulkUpdateContractLines; updates multiple rows by contract_line_id. Changing is_active can be refused (409) as in PUT /api/v1/contract-lines/{id}/activation; rows before the refused one stay updated. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkUpdateContractLinesBody } },
    responses: {
      200: { description: 'Bulk update completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      409: { description: DEACTIVATION_CONFLICT, schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contract-lines/bulk',
    summary: 'Bulk delete contract lines',
    description: 'Alias route to bulkDeleteContractLines; deletes multiple contract lines by ID list. The ids may come from the request body or, for clients that cannot send a body on DELETE, from the `contract_line_ids` query parameter. Requires billing:delete.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: BulkDeleteContractLinesQuery, body: { schema: BulkDeleteContractLinesBody, required: false } },
    responses: {
      200: { description: 'Bulk delete completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid, unparseable or missing request payload (no body and no `contract_line_ids` query parameter).', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:delete is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or delete blocked by dependency rules.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/bulk/create',
    summary: 'Bulk create contract lines (explicit route)',
    description: 'Same controller behavior as POST /api/v1/contract-lines/bulk. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkCreateContractLinesBody } },
    responses: {
      201: { description: 'Bulk create completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/bulk/update',
    summary: 'Bulk update contract lines (explicit route)',
    description: 'Same controller behavior as PUT /api/v1/contract-lines/bulk. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkUpdateContractLinesBody } },
    responses: {
      200: { description: 'Bulk update completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contract-lines/bulk/delete',
    summary: 'Bulk delete contract lines (explicit route)',
    description: 'Same controller behavior as DELETE /api/v1/contract-lines/bulk. The ids may come from the request body or from the `contract_line_ids` query parameter. Requires billing:delete.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: BulkDeleteContractLinesQuery, body: { schema: BulkDeleteContractLinesBody, required: false } },
    responses: {
      200: { description: 'Bulk delete completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid, unparseable or missing request payload (no body and no `contract_line_ids` query parameter).', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:delete is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or delete blocked by dependency rules.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/bulk/delete',
    summary: 'Bulk delete contract lines (POST alias)',
    description: 'Same controller behavior as DELETE /api/v1/contract-lines/bulk/delete, for clients that cannot send a body on DELETE. Requires billing:delete.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkDeleteContractLinesBody } },
    responses: {
      200: { description: 'Bulk delete completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid, unparseable or missing request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:delete is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or delete blocked by dependency rules.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/bulk/add-services',
    summary: 'Bulk add services to contract line',
    description: 'Adds multiple services to one contract_line_id and returns per-service success/failure results. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkAddServicesBody } },
    responses: {
      200: { description: 'Bulk service add completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-partial-failures-in-response': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contract-lines/bulk/remove-services',
    summary: 'Bulk remove services from contract line',
    description: 'Removes multiple services from one contract_line_id and returns per-service success/failure results. The ids may come from the request body or, for clients that cannot send a body on DELETE, from the `contract_line_id` + `service_ids` query parameters. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: BulkRemoveServicesQuery, body: { schema: BulkRemoveServicesBody, required: false } },
    responses: {
      200: { description: 'Bulk service removal completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid, unparseable or missing request payload (no body and no `contract_line_id` + `service_ids` query parameters).', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-partial-failures-in-response': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/bulk/remove-services',
    summary: 'Bulk remove services from contract line (POST alias)',
    description: 'Same controller behavior as DELETE /api/v1/contract-lines/bulk/remove-services, for clients that cannot send a body on DELETE. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: BulkRemoveServicesBody } },
    responses: {
      200: { description: 'Bulk service removal completed.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid, unparseable or missing request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or unhandled service failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-partial-failures-in-response': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/{id}/activation',
    summary: 'Set contract line activation',
    description: 'Activates or deactivates a contract line. Deactivating cancels its uninvoiced service periods and its scheduled prepaid block, and is refused (409) for the same reasons as DELETE /api/v1/client-contract-lines/{id}. Activating schedules them again: every period the line was active in for at least a part is invoiced, and the fees of periods that began and ended while it was inactive are not. A line deactivated before this call cancelled periods (changelog entry of 2026-12-24) counts as inactive since the day it was last changed. While the line is inactive, prepaid hours already paid for on it cover work on its services that no active contract line covers. Deactivation can require a reason when plan is in use. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, body: { schema: ActivationBody } },
    responses: {
      200: { description: 'Activation state updated.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      409: { description: DEACTIVATION_CONFLICT, schema: ContractLineCodedError },
      500: { description: 'Request context missing or activation business-rule failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}/analytics',
    summary: 'Get contract line analytics',
    description: 'Returns analytics aggregates for one contract line. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam },
    responses: {
      200: { description: 'Analytics payload returned.', schema: ContractLineApiSuccess },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or analytics query failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/{id}/copy',
    summary: 'Copy contract line',
    description:
      'Copies an existing contract line. Current implementation validates and uses `source_contract_line_id` from body, while path `{id}` is not consumed by service logic. A source line that invoices on the client billing schedule at a frequency other than the billing cycle it would bill on requires divergent_frequency_resolution; without it the request is refused (400). Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, body: { schema: CopyContractLineBody } },
    responses: {
      201: { description: 'Contract line copy created.', schema: ContractLineApiSuccess },
      400: {
        description:
          'Invalid request payload, or `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when the copy would bill a divergent '
          + 'frequency on the client schedule: error.details.resolutions lists the accepted '
          + 'divergent_frequency_resolution values. Raised before anything is written.',
        schema: ContractLineApiError,
      },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or copy operation failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-path-id-ignored-currently': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}/fixed-config',
    summary: 'Get fixed contract line config',
    description: 'Returns fixed-plan configuration for a non-template contract line; returns 404 when not found and 409 for contract template line IDs (use /api/v1/contract-templates/{templateId}/lines/{templateLineId}). Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam },
    responses: {
      200: { description: 'Fixed config returned.', schema: ContractLineApiSuccess },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      404: { description: 'Fixed configuration not found.', schema: ContractLineApiError },
      500: { description: 'Request context missing or service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/{id}/fixed-config',
    summary: 'Upsert fixed contract line config',
    description: 'Creates or updates fixed-plan configuration for a non-template contract line. Rejects contract template line IDs with 409 pointing to /api/v1/contract-templates/{templateId}/lines/{templateLineId}. Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, body: { schema: FixedConfigBody } },
    responses: {
      200: { description: 'Fixed config upserted.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}/services',
    summary: 'List contract line services',
    description: 'Returns all service configurations linked to a contract line. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam },
    responses: {
      200: { description: 'Service configurations returned.', schema: ContractLineApiSuccess },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-lines/{id}/services',
    summary: 'Add service to contract line',
    description: 'Adds one service configuration to a contract line; rejects duplicates. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, body: { schema: AddServiceBody } },
    responses: {
      201: { description: 'Service added to contract line.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service-level validation failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}/services/{serviceId}',
    summary: 'Get contract line service details',
    description:
      'Route inventory advertises item lookup, but current route handler delegates to getContractLineServices and returns the full service list for `{id}`; `{serviceId}` is effectively ignored in the GET path. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineServiceParam },
    responses: {
      200: { description: 'Current implementation returns full service list for the contract line.', schema: ContractLineApiSuccess },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-service-id-ignored-by-get-handler': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contract-lines/{id}/services/{serviceId}',
    summary: 'Update contract line service',
    description: 'Updates service configuration for one `{id}` + `{serviceId}` pair. With `allow_mid_period: true` it records a dated quantity-only true-up (see docs/api/contract-line-mid-period-true-ups.md). Requires billing:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineServiceParam, body: { schema: UpdateServiceBody } },
    responses: {
      200: { description: 'Service configuration updated. Mid-period requests also return `replayed` and `unchanged` flags and the `revision`.', schema: ContractLineApiSuccess },
      400: { description: 'VALIDATION_ERROR: invalid payload, bad date, missing quantity/date with allow_mid_period, or price fields on a mid-period change.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:update is required.', schema: ContractLineCodedError },
      409: { description: 'REVISION_EXISTS, REVISION_VERSION_CONFLICT or IDEMPOTENCY_KEY_REUSED. details.current_revision carries the stored revision for the first two.', schema: ContractLineCodedError },
      422: { description: 'MID_PERIOD_DATE_NOT_ELIGIBLE, MID_PERIOD_BOUNDARY_MISMATCH or TRUE_UP_NOT_ELIGIBLE.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contract-lines/{id}/services/{serviceId}',
    summary: 'Remove service from contract line',
    description: 'Removes one service configuration from a contract line. Requires billing:delete.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineServiceParam },
    responses: {
      204: { description: 'Service removed.', emptyBody: true },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:delete is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or service removal failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-returns-json-with-204-currently': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contract-lines/{id}/usage-metrics',
    summary: 'Get contract line usage metrics',
    description: 'Returns the time logged against a contract line and the minutes used from its buckets of hours in the window [period_start, period_end), the last 30 days by default. All amounts are minutes; no cost is reported. Requires billing:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineIdParam, query: UsageMetricsQuery },
    responses: {
      200: { description: 'Usage metrics returned.', schema: UsageMetricsResponse },
      400: { description: 'The id is not a UUID, a date is invalid, or period_end is not after period_start.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ContractLineCodedError },
      404: { description: 'Contract line not found.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or usage query failure.', schema: ContractLineApiError },
    },
    extensions: commonExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-line-templates',
    summary: 'Create contract line template',
    description: 'Creates a contract line template with optional default services. The template is a Contract Line Preset, so it also appears in the product under contract line presets. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CreateTemplateBody } },
    responses: {
      201: { description: 'Template created.', schema: TemplateResponse },
      400: { description: 'Invalid request payload, or default_services names a service that does not exist.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing at middleware.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      500: { description: 'Request context missing or template creation failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
      'x-id-provenance': { template_id: 'contract_line_presets.preset_id' },
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contract-line-templates/{id}/create-contract-line',
    summary: 'Create contract line from template',
    description:
      'Creates a contract line on the client contract named by contract_id, copying the services and rates of a template (a Contract Line Preset). The template id is taken from the path `{id}` (it takes precedence over any template_id in the body), and the rest of the body is validated with createPlanFromTemplateSchema. Authenticated and tenant-scoped via withApiKeyRouteAuth. Requires billing:create.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContractLineTemplateParam, body: { schema: CreateFromTemplateBody } },
    responses: {
      201: { description: 'Contract line created from template.', schema: ContractLineApiSuccess },
      400: { description: 'Invalid request payload, contract_id names a contract template, override_services names a service that is not on the template, an Hourly service has no rate, or `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when divergent_frequency_resolution is needed. Nothing is written.', schema: ContractLineApiError },
      401: { description: 'x-api-key missing/invalid.', schema: ContractLineApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ContractLineCodedError },
      404: { description: 'Template or contract not found.', schema: ContractLineCodedError },
      500: { description: 'Template application failure.', schema: ContractLineApiError },
    },
    extensions: {
      ...commonExtensions,
    },
    edition: 'both',
  });
}
