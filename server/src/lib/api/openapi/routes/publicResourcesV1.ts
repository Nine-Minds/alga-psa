import type { ZodTypeAny } from 'zod';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import { LINE_BILLING_PROFILE_DESCRIPTION } from '../../schemas/contractLineSchemas';

/**
 * Real metadata for assorted single-endpoint public resources that were
 * previously served by the route-inventory backfill (placeholder descriptions).
 * Documents each endpoint as it actually behaves — including namespace-root
 * 404s, EE-gated features, and deprecated aliases.
 */
export function registerPublicResourcesV1Routes(
  registry: ApiOpenApiRegistry,
  deps: { ErrorResponse: ZodTypeAny },
) {
  const err = deps.ErrorResponse;
  const Success = registry.registerSchema(
    'PublicV1Success',
    zOpenApi.object({
      data: zOpenApi.union([zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()), zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()))]),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const stdErrs = (extra?: Record<number, string>) => ({
    400: { description: 'Invalid request.', schema: err },
    401: { description: 'API key missing/invalid.', schema: err },
    403: { description: 'Caller lacks the required permission.', schema: err },
    ...(extra ? Object.fromEntries(Object.entries(extra).map(([c, d]) => [Number(c), { description: d, schema: err }])) : {}),
    500: { description: 'Unexpected error.', schema: err },
  });

  // Namespace-root 404 stubs — no resource of their own; point to sub-resources.
  const namespaceRoot = (path: string, name: string, hint: string) =>
    registry.registerRoute({
      method: 'get', path,
      summary: `${name} API namespace root`,
      description: `Namespace root with no resource of its own — it returns 404. ${hint}`,
      tags: [name], security: [{ ApiKeyAuth: [] }],
      responses: {
        404: { description: 'Always — this root has no resource; call a sub-resource path.', schema: err },
        401: { description: 'API key missing/invalid.', schema: err },
      },
      extensions: { 'x-namespace-root': true },
      edition: 'both',
    });

  namespaceRoot('/api/v1/billing', 'Billing', 'Use /api/v1/financial/invoices, /api/v1/financial/transactions, /api/v1/financial/credits, and /api/v1/billing-analytics/overview.');
  namespaceRoot('/api/v1/comments', 'Comments', 'Comments are accessed per ticket: /api/v1/tickets/{id}/comments and its sub-paths.');
  namespaceRoot('/api/v1/documents', 'Documents', 'Documents are accessed per parent entity, e.g. /api/v1/tickets/{id}/documents.');
  namespaceRoot('/api/v1/email', 'Email', 'Use the email provider and webhook endpoints rather than this root.');

  // AI document assist (EE-gated, streaming).
  registry.registerRoute({
    method: 'post', path: '/api/v1/ai/document-assist',
    summary: 'AI document assistance (streaming, EE)',
    description: 'Streams AI-generated document edits using the tenant\'s configured LLM provider. Enterprise Edition feature gated by the AI add-on tier and a feature flag; authenticated with the AI_DOCUMENT_API_KEY via the x-api-key header. Returns a streamed text response (501 on Community Edition).',
    tags: ['AI'], security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: registry.registerSchema('AiDocumentAssistBody', zOpenApi.object({
      instruction: zOpenApi.string().describe('What the assistant should do.'),
      documentContext: zOpenApi.string().describe('Current document text/context.'),
      documentId: zOpenApi.string().guid().optional(),
      tenantId: zOpenApi.string().guid(),
      connectedUserNames: zOpenApi.array(zOpenApi.string()).optional(),
    })) } },
    responses: {
      200: { description: 'Streamed AI edit suggestions (text/event-stream).', schema: Success },
      401: { description: 'AI_DOCUMENT_API_KEY missing/invalid.', schema: err },
      403: { description: 'AI add-on/feature flag not enabled.', schema: err },
      501: { description: 'Not available on Community Edition.', schema: err },
      500: { description: 'Unexpected error.', schema: err },
    },
    extensions: { 'x-edition-feature': 'ee-ai', 'x-streaming': true },
    edition: 'both',
  });

  // Fleet-wide software search.
  registry.registerRoute({
    method: 'get', path: '/api/v1/software/search',
    summary: 'Search software across the fleet',
    description: 'Searches installed software across all assets in the tenant, with filters for name/publisher search, category, software_type, is_managed, is_security_relevant, and client_id. Paginated. The route bridges the x-api-key identity into the searchSoftwareFleetWide withAuth action (session callers without a key use the session), which is tenant-scoped and requires asset:read and applies record-level read authorization. Missing or invalid credentials return 401, a caller without asset:read returns 403, and invalid parameters return 400.',
    tags: ['Software'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('SoftwareSearchQuery', zOpenApi.object({
      search: zOpenApi.string().optional(),
      category: zOpenApi.string().optional(),
      software_type: zOpenApi.string().optional(),
      is_managed: zOpenApi.enum(['true', 'false']).optional(),
      is_security_relevant: zOpenApi.enum(['true', 'false']).optional(),
      client_id: zOpenApi.string().guid().optional(),
      page: zOpenApi.number().int().min(1).optional(),
      limit: zOpenApi.number().int().min(1).max(100).optional(),
    })) },
    responses: { 200: { description: 'Matching software, paginated.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-auth-via': 'middleware-apikey+withAuth-action' },
    edition: 'both',
  });

  // Countries — global ISO reference data behind the client/location country pickers.
  registry.registerRoute({
    method: 'get', path: '/api/v1/countries',
    summary: 'List countries',
    description: 'Lists the active ISO 3166-1 countries (code, name, dialing code) available for client locations. Global reference data, identical for every tenant; any authenticated caller may read it.',
    tags: ['Countries'], security: [{ ApiKeyAuth: [] }],
    responses: {
      200: {
        description: 'Active countries sorted by name.',
        schema: registry.registerSchema('CountriesEnvelope', zOpenApi.object({
          data: zOpenApi.array(zOpenApi.object({
            code: zOpenApi.string().length(2).describe('ISO 3166-1 alpha-2'),
            name: zOpenApi.string(),
            phone_code: zOpenApi.string().nullable().optional().describe('International dialing prefix, e.g. +1'),
          })),
        })),
      },
      401: { description: 'API key missing/invalid.', schema: err },
      500: { description: 'Unexpected error.', schema: err },
    },
    extensions: { 'x-tenant-scoped': false },
    edition: 'both',
  });

  // Priorities.
  registry.registerRoute({
    method: 'get', path: '/api/v1/priorities',
    summary: 'List priorities',
    description: 'Lists ticket priorities for the tenant with pagination and sorting.',
    tags: ['Priorities'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('PriorityListQuery', zOpenApi.object({
      page: zOpenApi.number().int().min(1).optional(),
      limit: zOpenApi.number().int().min(1).max(100).optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
    })) },
    responses: { 200: { description: 'Priorities.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'ticket', 'x-rbac-action': 'read' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'get', path: '/api/v1/priorities/{id}',
    summary: 'Get a priority',
    description: 'Returns a single priority by id.',
    tags: ['Priorities'], security: [{ ApiKeyAuth: [] }],
    request: { params: registry.registerSchema('PriorityIdParam', zOpenApi.object({ id: zOpenApi.string().guid() })) },
    responses: { 200: { description: 'The priority.', schema: Success }, ...stdErrs({ 404: 'Priority not found.' }) },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'ticket', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  // Extensions (EE-only; 501 on CE).
  const ExtensionActionBody = registry.registerSchema('ExtensionActionBody', zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).describe('Extension install/uninstall payload (handled by the EE extension service).'));
  for (const action of ['install', 'uninstall'] as const) {
    registry.registerRoute({
      method: 'post', path: `/api/v1/extensions/${action}`,
      summary: `${action[0].toUpperCase()}${action.slice(1)} an extension (EE)`,
      description: `${action[0].toUpperCase()}${action.slice(1)}s a tenant extension. Enterprise Edition feature requiring the extensions capability and the psa product; returns 501 on Community Edition.`,
      tags: ['Extensions'], security: [{ ApiKeyAuth: [] }],
      request: { body: { schema: ExtensionActionBody } },
      responses: {
        200: { description: `Extension ${action} accepted.`, schema: Success },
        401: { description: 'API key missing/invalid.', schema: err },
        403: { description: 'Extensions capability/product not available.', schema: err },
        501: { description: 'Not available on Community Edition.', schema: err },
        500: { description: 'Unexpected error.', schema: err },
      },
      extensions: { 'x-edition-feature': 'ee-extensions' },
      edition: 'both',
    });
  }

  // Company contract lines (DEPRECATED alias of client-contract-lines).
  const ccLineDeprecation = 'Deprecated: use /api/v1/client-contract-lines. This path is an alias kept for backwards compatibility.';
  registry.registerRoute({
    method: 'get', path: '/api/v1/company-contract-lines',
    summary: 'List company contract lines (deprecated)',
    description: `Lists client contract lines (contract_lines joined to client contracts), with filters and pagination. Requires billing:read. ${ccLineDeprecation}`,
    tags: ['Contract Lines'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('CompanyContractLineListQuery', zOpenApi.object({
      page: zOpenApi.number().int().min(1).optional(),
      limit: zOpenApi.number().int().min(1).max(100).optional(),
      client_id: zOpenApi.string().guid().optional(),
      contract_line_id: zOpenApi.string().guid().optional(),
    })) },
    responses: { 200: { description: 'Client contract lines.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-deprecated': true, 'x-replaced-by': '/api/v1/client-contract-lines' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'post', path: '/api/v1/company-contract-lines',
    summary: 'Assign contract line to client (deprecated)',
    description: `Assigns a contract line to a client by cloning a template line into the client contract. A template line that invoices on the client billing schedule at a frequency other than the billing cycle it would bill on requires divergent_frequency_resolution; without it the request is refused (400). Requires billing:create. ${ccLineDeprecation}`,
    tags: ['Contract Lines'], security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: registry.registerSchema('CompanyContractLineBody', zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      contract_line_id: zOpenApi.string().guid(),
      client_contract_id: zOpenApi.string().guid().optional(),
      custom_rate: zOpenApi.number().optional(),
      divergent_frequency_resolution: zOpenApi.enum(['contract-cadence', 'client-period']).optional(),
      billing_profile_id: zOpenApi.string().guid().nullable().optional().describe(LINE_BILLING_PROFILE_DESCRIPTION),
    })) } },
    responses: { 201: { description: 'Assignment created.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-deprecated': true, 'x-replaced-by': '/api/v1/client-contract-lines' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'delete', path: '/api/v1/company-contract-lines/{id}',
    summary: 'Unassign contract line (deprecated)',
    description: `A contract line can be removed on and after the date it is invoiced through, once every service period with a fee that has ended is invoiced; an invoice of any status counts, so delete a draft first to remove a line it bills ahead. To remove a line without invoicing its finished periods, send discard_unbilled_periods=true: their fees are given up for good. The line is deactivated, not deleted, and later invoices leave it out, including approved time and usage already assigned to the line and not yet invoiced: Billing > Automatic Invoices lists that work as not billed until the line is active again. Prepaid hours already paid for on the line stay usable: they cover work on its services that no active contract line covers, until they are used up or expire. Removing a line that is already inactive answers 204 and changes nothing. Requires billing:update, and also billing:delete when discard_unbilled_periods=true. ${ccLineDeprecation}`,
    tags: ['Contract Lines'], security: [{ ApiKeyAuth: [] }],
    request: {
      params: registry.registerSchema('CompanyContractLineIdParam', zOpenApi.object({ id: zOpenApi.string().guid() })),
      query: registry.registerSchema('CompanyContractLineRemoveQuery', zOpenApi.object({
        discard_unbilled_periods: zOpenApi.enum(['true', 'false']).optional()
          .describe('true removes the line without invoicing its finished service periods. Their fees are given up for good.'),
      })),
    },
    responses: {
      204: { description: 'Unassigned.', emptyBody: true },
      ...stdErrs({ 403: 'Permission denied: billing:update is required, and billing:delete as well when discard_unbilled_periods=true.', 404: 'Not found.', 409: 'Nothing was changed. error.details.reason is INVOICED_THROUGH (the line is invoiced through error.details.date), UNBILLED_PERIODS (service periods with a fee that ended by error.details.date are not invoiced), ACTIVE_BUCKET_USAGE (its bucket of hours has usage in a period that ends on error.details.date) or SHARED_BY_ASSIGNMENTS (its contract has more than one active assignment for this client).' }),
    },
    extensions: { 'x-tenant-scoped': true, 'x-deprecated': true, 'x-replaced-by': '/api/v1/client-contract-lines' },
    edition: 'both',
  });

  // Accounting exports (Xero CSV). The legacy v1 xero-csv route handlers are
  // gated by accounting_integrations:exports_execute — the same capability as
  // the modern /api/accounting/csv/* routes — not the phantom billing:manage
  // resource that used to always deny by accident.
  registry.registerRoute({
    method: 'get', path: '/api/v1/accounting-exports/xero-csv/client-export',
    summary: 'Export clients as Xero Contacts CSV',
    description: 'Generates a Xero Contacts import CSV from the tenant clients (optionally limited to clientIds). Returns a CSV file. Requires accounting_integrations:exports_execute.',
    tags: ['Accounting Exports'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('XeroClientExportQuery', zOpenApi.object({ clientIds: zOpenApi.string().optional().describe('Comma-separated client UUIDs to limit the export.') })) },
    responses: { 200: { description: 'CSV file (text/csv attachment).', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'accounting_integrations', 'x-rbac-action': 'exports_execute', 'x-response-content-type': 'text/csv' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'post', path: '/api/v1/accounting-exports/xero-csv/client-import',
    summary: 'Import Xero Contacts CSV',
    description: 'Ingests a Xero Contacts CSV and matches/creates/updates clients. Accepts multipart file, JSON csvContent, or raw CSV. Supports preview mode and createNew/updateExisting/matchBy options. Requires accounting_integrations:exports_execute.',
    tags: ['Accounting Exports'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('XeroClientImportQuery', zOpenApi.object({
      preview: zOpenApi.enum(['true', 'false']).optional(),
      createNew: zOpenApi.enum(['true', 'false']).optional(),
      updateExisting: zOpenApi.enum(['true', 'false']).optional(),
      matchBy: zOpenApi.string().optional(),
    })) },
    responses: { 200: { description: 'Import preview or result.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'accounting_integrations', 'x-rbac-action': 'exports_execute', 'x-request-content-type': 'multipart/form-data or application/json or text/csv' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'post', path: '/api/v1/accounting-exports/xero-csv/tax-import',
    summary: 'Import Xero invoice tax CSV',
    description: 'Ingests a Xero Invoice Details Report CSV, extracts per-invoice tax amounts, and updates the matching Alga invoices. Accepts multipart file, JSON csvContent, or raw CSV; supports preview mode. Requires accounting_integrations:exports_execute.',
    tags: ['Accounting Exports'], security: [{ ApiKeyAuth: [] }],
    request: { query: registry.registerSchema('XeroTaxImportQuery', zOpenApi.object({ preview: zOpenApi.enum(['true', 'false']).optional() })) },
    responses: { 200: { description: 'Import preview or result.', schema: Success }, ...stdErrs() },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'accounting_integrations', 'x-rbac-action': 'exports_execute', 'x-request-content-type': 'multipart/form-data or application/json or text/csv' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'get', path: '/api/v1/accounting-exports/{batchId}/download',
    summary: 'Download an accounting export batch',
    description: 'Regenerates and returns the export file (CSV/IIF) for a stored export batch using its registered adapter (xero_csv, quickbooks_desktop). Requires accounting_integrations:exports_execute.',
    tags: ['Accounting Exports'], security: [{ ApiKeyAuth: [] }],
    request: { params: registry.registerSchema('AccountingBatchIdParam', zOpenApi.object({ batchId: zOpenApi.string().describe('Export batch identifier.') })) },
    responses: { 200: { description: 'Regenerated export file (attachment).', schema: Success }, ...stdErrs({ 404: 'Batch not found.' }) },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'accounting_integrations', 'x-rbac-action': 'exports_execute' },
    edition: 'both',
  });
}
