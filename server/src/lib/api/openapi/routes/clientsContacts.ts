import { createContactSchema, updateContactSchema } from '../../schemas/contact';
import { BILLING_CYCLES } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import {
  clientLocationResponseSchema,
  clientResponseSchema,
  clientStatsResponseSchema,
} from '../../schemas/client';
import { LINE_BILLING_PROFILE_DESCRIPTION } from '../../schemas/contractLineSchemas';
import {
  registerArrayEnvelope,
  registerPaginatedEnvelope,
  registerSuccessEnvelope,
} from '../responseSchemas';

export function registerClientContactRoutes(registry: ApiOpenApiRegistry) {
  const clientTag = 'Clients';
  const contactTag = 'Contacts';
  const contractTag = 'Client Contract Lines';

  const ClientIdParam = registry.registerSchema('ClientIdParam', zOpenApi.object({ id: zOpenApi.string().guid() }));
  const ClientLocationIdParams = registry.registerSchema(
    'ClientLocationIdParams',
    zOpenApi.object({ id: zOpenApi.string().guid(), locationId: zOpenApi.string().guid() }),
  );
  const ContactIdParam = registry.registerSchema('ContactIdParam', zOpenApi.object({ id: zOpenApi.string().guid() }));
  const ClientContractLineIdParam = registry.registerSchema(
    'ClientContractLineIdParam',
    zOpenApi.object({ id: zOpenApi.string().guid() }),
  );

  const RemoveContractLineQuery = registry.registerSchema(
    'RemoveContractLineQuery',
    zOpenApi.object({
      discard_unbilled_periods: zOpenApi.enum(['true', 'false']).optional()
        .describe('true removes the line without invoicing its finished service periods. Their fees are given up for good.'),
    }),
  );

  const ClientListQuery = registry.registerSchema(
    'ClientListQuery',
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
      client_name: zOpenApi.string().optional(),
      email: zOpenApi.string().optional(),
      client_type: zOpenApi.enum(['company', 'individual']).optional(),
      billing_cycle: zOpenApi.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']).optional(),
      is_inactive: zOpenApi.enum(['true', 'false']).optional().describe(
        'Filters to inactive clients when true and active clients when false; omit to include all clients.',
      ),
      is_tax_exempt: zOpenApi.enum(['true', 'false']).optional(),
      account_manager_id: zOpenApi.string().guid().optional(),
      region_code: zOpenApi.string().optional(),
      credit_balance_min: zOpenApi.string().optional(),
      credit_balance_max: zOpenApi.string().optional(),
      has_credit_limit: zOpenApi.enum(['true', 'false']).optional(),
      industry: zOpenApi.string().optional(),
      company_size: zOpenApi.string().optional(),
    }),
  );

  const ClientBody = registry.registerSchema(
    'ClientBody',
    zOpenApi.object({
      client_name: zOpenApi.string().min(1).max(255),
      phone_no: zOpenApi.string().optional(),
      email: zOpenApi.string().email().optional(),
      url: zOpenApi.string().url().optional(),
      address: zOpenApi.string().optional(),
      client_type: zOpenApi.enum(['company', 'individual']).optional(),
      tax_id_number: zOpenApi.string().optional(),
      notes: zOpenApi.string().optional(),
      properties: zOpenApi.object({
        tax_id: zOpenApi.string().optional().openapi({
          deprecated: true,
          description: 'Deprecated legacy input. Send tax_id_number instead.',
        }),
      }).catchall(zOpenApi.unknown()).optional(),
      payment_terms: zOpenApi.string().nullable().optional().describe('Built-in term key or active tenant payment term UUID. Null or empty inherits the tenant default.'),
      billing_cycle: zOpenApi.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']),
      credit_limit: zOpenApi.number().min(0).optional(),
      default_currency_code: zOpenApi.string().min(3).max(3).optional(),
      preferred_payment_method: zOpenApi.string().optional(),
      auto_invoice: zOpenApi.boolean().optional(),
      invoice_delivery_method: zOpenApi.enum(['email', 'mail', 'portal']).optional(),
      region_code: zOpenApi.string().optional(),
      is_tax_exempt: zOpenApi.boolean().optional(),
      tax_exemption_certificate: zOpenApi.string().optional(),
      timezone: zOpenApi.string().optional(),
      invoice_template_id: zOpenApi.string().guid().optional(),
      billing_contact_id: zOpenApi.string().guid().optional(),
      billing_email: zOpenApi.string().email().optional(),
      account_manager_id: zOpenApi.string().guid().optional(),
      is_inactive: zOpenApi.boolean().optional(),
      lifecycle_status: zOpenApi.enum(['prospect', 'active', 'former']).optional().describe(
        'Relationship lifecycle (default active on create). The Clients list shows only active clients by default, so prospect and former clients are hidden there until the user changes the Lifecycle filter. Only send prospect or former when the user explicitly asks for that status.',
      ),
      tags: zOpenApi.array(zOpenApi.string()).optional(),
    }),
  );

  const ClientUpdateBody = ClientBody.omit({ email: true, phone_no: true, address: true }).extend({
    payment_terms: zOpenApi.string().nullable().optional().describe(
      'Choose a built-in key or active tenant payment term UUID. Null or empty inherits the tenant default. Existing legacy text or archived terms may be returned unchanged.',
    ),
    deactivate_contacts: zOpenApi.boolean().optional().describe(
      'With is_inactive=true: also deactivate the client\'s contacts and their portal users (default true). Requires contact:update when true.',
    ),
  });

  const ClientLocationBody = registry.registerSchema(
    'ClientLocationBody',
    zOpenApi.object({
      location_name: zOpenApi.string().optional(),
      address_line1: zOpenApi.string().optional(),
      address_line2: zOpenApi.string().optional(),
      address_line3: zOpenApi.string().optional(),
      city: zOpenApi.string().optional(),
      state_province: zOpenApi.string().optional(),
      postal_code: zOpenApi.string().optional(),
      country_code: zOpenApi.string().min(2).max(3),
      country_name: zOpenApi.string().min(1),
      region_code: zOpenApi.string().optional(),
      is_billing_address: zOpenApi.boolean().optional(),
      is_shipping_address: zOpenApi.boolean().optional(),
      is_default: zOpenApi.boolean().optional(),
      phone: zOpenApi.string().optional(),
      fax: zOpenApi.string().optional(),
      email: zOpenApi.string().email().optional(),
      notes: zOpenApi.string().optional(),
      default_billing_profile_id: zOpenApi.string().guid().nullable().optional().describe('Billing profile pre-filled on new tickets and assets at this location. It does not move contract charges: assign the contract or the contract line for that. Must be an active profile of the client in the path; null clears it.'),
      is_active: zOpenApi.boolean().optional(),
    }),
  );

  const ContactListQuery = registry.registerSchema(
    'ContactListQuery',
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
      full_name: zOpenApi.string().optional(),
      email: zOpenApi.string().optional(),
      phone_number: zOpenApi.string().optional(),
      client_id: zOpenApi.string().guid().optional(),
      role: zOpenApi.string().optional(),
      is_inactive: zOpenApi.enum(['true', 'false']).optional(),
      has_client: zOpenApi.enum(['true', 'false']).optional(),
      client_name: zOpenApi.string().optional(),
      location_id: zOpenApi.string().uuid().optional()
        .describe('Contacts linked to this client location in any role, primary or not.'),
      work_arrangement: zOpenApi.enum(['on_site', 'hybrid', 'remote']).optional(),
    }),
  );

  // Registered from the real validator schemas so the docs cannot drift from them.
  const ContactBody = registry.registerSchema('ContactBody', createContactSchema);
  const ContactUpdateBody = registry.registerSchema('ContactUpdateBody', updateContactSchema);

  const ContactSearchQuery = registry.registerSchema(
    'ContactSearchQuery',
    zOpenApi.object({
      query: zOpenApi.string().min(1),
      fields: zOpenApi.string().optional().describe('Comma-separated field list; parsed by contactSearchSchema transform.'),
      client_id: zOpenApi.string().guid().optional(),
      include_inactive: zOpenApi.enum(['true', 'false']).optional(),
      limit: zOpenApi.string().optional(),
    }),
  );

  const ContactExportQuery = registry.registerSchema(
    'ContactExportQuery',
    zOpenApi.object({
      format: zOpenApi.enum(['csv', 'json']).optional(),
      include_inactive: zOpenApi.enum(['true', 'false']).optional(),
      client_id: zOpenApi.string().guid().optional(),
      fields: zOpenApi.string().optional().describe('Array schema expects parsed list, but URL values arrive as string.'),
    }),
  );

  const ClientContractLineQuery = registry.registerSchema(
    'ClientContractLineQuery',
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
      client_id: zOpenApi.string().guid().optional(),
      contract_line_id: zOpenApi.string().guid().optional(),
      service_category: zOpenApi.string().optional(),
      is_active: zOpenApi.enum(['true', 'false']).optional(),
      has_custom_rate: zOpenApi.enum(['true', 'false']).optional(),
      is_contractd: zOpenApi.enum(['true', 'false']).optional(),
      start_date_from: zOpenApi.string().datetime().optional(),
      start_date_to: zOpenApi.string().datetime().optional(),
      end_date_from: zOpenApi.string().datetime().optional(),
      end_date_to: zOpenApi.string().datetime().optional(),
    }),
  );

  const ClientContractLineBody = registry.registerSchema(
    'ClientContractLineBody',
    zOpenApi.object({
      client_id: zOpenApi.string().guid(),
      contract_line_id: zOpenApi.string().guid(),
      service_category: zOpenApi.string().optional(),
      start_date: zOpenApi.string().datetime(),
      end_date: zOpenApi.string().datetime().optional(),
      is_active: zOpenApi.boolean().optional(),
      custom_rate: zOpenApi.number().min(0).optional(),
      client_contract_id: zOpenApi.string().guid().optional(),
      billing_profile_id: zOpenApi.string().guid().nullable().optional().describe(LINE_BILLING_PROFILE_DESCRIPTION),
      // The assignment clones a template line onto the client's contract. A
      // client-cadence line bills once per CLIENT billing period at its full
      // rate, so a template frequency the client's cycle does not match needs an
      // explicit answer instead of being accepted and ignored.
      divergent_frequency_resolution: zOpenApi
        .enum(['contract-cadence', 'client-period'])
        .optional(),
    }),
  );

  const ApiError = registry.registerSchema(
    'ClientContactApiError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  // The client locations a person works at, primary first. Address fields are read through from the
  // client location, so a caller never has to fetch it separately.
  const ContactLocationLink = registry.registerSchema(
    'ContactLocationLink',
    zOpenApi.object({
      location_id: zOpenApi.string().uuid(),
      location_name: zOpenApi.string().nullable(),
      is_primary: zOpenApi.boolean(),
      is_active: zOpenApi.boolean(),
      address_line1: zOpenApi.string().nullable().optional(),
      address_line2: zOpenApi.string().nullable().optional(),
      address_line3: zOpenApi.string().nullable().optional(),
      city: zOpenApi.string().nullable().optional(),
      state_province: zOpenApi.string().nullable().optional(),
      postal_code: zOpenApi.string().nullable().optional(),
      country_code: zOpenApi.string().nullable().optional(),
      country_name: zOpenApi.string().nullable().optional(),
    }),
  );

  const ContactGroupLink = registry.registerSchema(
    'ContactGroupLink',
    zOpenApi.object({
      group_id: zOpenApi.string().guid(),
      name: zOpenApi.string(),
      limits_portal_visibility: zOpenApi.boolean(),
    }),
  );

  const ContactResource = registry.registerSchema(
    'ContactResource',
    zOpenApi.object({
      contact_name_id: zOpenApi.string().guid(),
      full_name: zOpenApi.string(),
      client_id: zOpenApi.string().guid().nullable(),
      email: zOpenApi.string().email(),
      role: zOpenApi.string().nullable(),
      created_at: zOpenApi.string().datetime(),
      updated_at: zOpenApi.string().datetime(),
      is_inactive: zOpenApi.boolean(),
      tenant: zOpenApi.string().guid(),
      phone_numbers: zOpenApi
        .array(
          zOpenApi.object({
            contact_phone_number_id: zOpenApi.string().guid(),
            phone_number: zOpenApi.string(),
            normalized_phone_number: zOpenApi.string(),
            canonical_type: zOpenApi.string().nullable().optional(),
            custom_phone_type_id: zOpenApi.string().guid().nullable().optional(),
            custom_type: zOpenApi.string().nullable(),
            is_default: zOpenApi.boolean(),
            display_order: zOpenApi.number().int().nonnegative(),
          }),
        )
        .optional(),
      additional_email_addresses: zOpenApi
        .array(
          zOpenApi.object({
            contact_additional_email_address_id: zOpenApi.string().guid(),
            email_address: zOpenApi.string().email(),
            normalized_email_address: zOpenApi.string().email(),
            canonical_type: zOpenApi.string().nullable().optional(),
            custom_email_type_id: zOpenApi.string().guid().nullable().optional(),
            custom_type: zOpenApi.string().nullable(),
            display_order: zOpenApi.number().int().nonnegative(),
          }),
        )
        .optional(),
      default_phone_number: zOpenApi.string().nullable().optional(),
      default_phone_type: zOpenApi.string().nullable().optional(),
      primary_email_canonical_type: zOpenApi.string().nullable().optional(),
      primary_email_custom_type_id: zOpenApi.string().guid().nullable().optional(),
      primary_email_type: zOpenApi.string().nullable().optional(),
      notes: zOpenApi.string().nullable().optional(),
      work_arrangement: zOpenApi.enum(['on_site', 'hybrid', 'remote']).nullable().optional(),
      locations: zOpenApi.array(ContactLocationLink).optional(),
      contact_groups: zOpenApi.array(ContactGroupLink).optional().describe(
        'Contact groups the contact is in. Read-only here: change them through /api/v1/contacts/{id}/contact-groups.',
      ),
      removedGroups: zOpenApi.array(zOpenApi.object({ group_id: zOpenApi.string().guid(), name: zOpenApi.string() })).optional().describe(
        'On an update that changes client_id: the groups of the previous client the contact was taken out of.',
      ),
      avatarUrl: zOpenApi.string().nullable().optional(),
      tags: zOpenApi.array(zOpenApi.string()).optional(),
      client_name: zOpenApi.string().nullable().optional(),
    }),
  );

  const ContactStatsResource = registry.registerSchema(
    'ContactStatsResource',
    zOpenApi.object({
      total_contacts: zOpenApi.number(),
      active_contacts: zOpenApi.number(),
      inactive_contacts: zOpenApi.number(),
      contacts_with_client: zOpenApi.number(),
      contacts_without_client: zOpenApi.number(),
      contacts_by_role: zOpenApi.record(zOpenApi.string(), zOpenApi.number()),
      recent_contacts: zOpenApi.number(),
    }),
  );

  const ClientContractLineResource = registry.registerSchema(
    'ClientContractLineResource',
    zOpenApi.object({
      client_contract_line_id: zOpenApi.string().guid(),
      client_id: zOpenApi.string().guid(),
      contract_line_id: zOpenApi.string().guid(),
      service_category: zOpenApi.string().nullable().optional(),
      start_date: zOpenApi.string().datetime(),
      end_date: zOpenApi.string().datetime().nullable().optional(),
      is_active: zOpenApi.boolean(),
      custom_rate: zOpenApi.number().nullable().optional(),
      client_contract_id: zOpenApi.string().guid().nullable().optional(),
      tenant: zOpenApi.string().guid().optional(),
    }),
  );

  const ContactExportRow = registry.registerSchema(
    'ContactExportRow',
    zOpenApi.object({
      contact_name_id: zOpenApi.string().guid(),
      full_name: zOpenApi.string(),
      email: zOpenApi.string().email().nullable(),
      role: zOpenApi.string().nullable(),
      is_inactive: zOpenApi.boolean(),
      created_at: zOpenApi.string().datetime(),
      client_name: zOpenApi.string().nullable(),
      default_phone_number: zOpenApi.string().nullable(),
      default_phone_type: zOpenApi.string().nullable(),
      work_arrangement: zOpenApi.string().nullable().optional(),
      // `format=json` returns the links; `format=csv` flattens them into the Locations and
      // Primary Location columns ("Warehouse; Head office").
      locations: zOpenApi.array(ContactLocationLink).optional(),
    }),
  );

  const ClientEnvelope = registerSuccessEnvelope(registry, 'ClientEnvelope', clientResponseSchema);
  const ClientCreateEnvelope = registerSuccessEnvelope(
    registry,
    'ClientCreateEnvelope',
    clientResponseSchema.extend({
      warnings: zOpenApi.array(zOpenApi.string()).optional().openapi({
        description: 'Fields that were supplied but not saved. Absent when everything was saved.',
      }),
    }),
  );
  const PaginatedClientEnvelope = registerPaginatedEnvelope(registry, 'PaginatedClientEnvelope', clientResponseSchema);
  const ClientStatsEnvelope = registerSuccessEnvelope(registry, 'ClientStatsEnvelope', clientStatsResponseSchema);
  const ContactEnvelope = registerSuccessEnvelope(registry, 'ClientContactEnvelope', ContactResource);
  const PaginatedContactEnvelope = registerPaginatedEnvelope(registry, 'PaginatedContactEnvelope', ContactResource);
  const ContactSearchEnvelope = registerArrayEnvelope(registry, 'ContactSearchEnvelope', ContactResource);
  const ContactStatsEnvelope = registerSuccessEnvelope(registry, 'ContactStatsEnvelope', ContactStatsResource);
  const ClientLocationsEnvelope = registerArrayEnvelope(registry, 'ClientLocationsEnvelope', clientLocationResponseSchema);
  const ClientLocationEnvelope = registerSuccessEnvelope(registry, 'ClientLocationEnvelope', clientLocationResponseSchema);
  const ContactExportEnvelope = registerArrayEnvelope(registry, 'ContactExportEnvelope', ContactExportRow);

  const ClientContractLineListItem = registry.registerSchema(
    'ClientContractLineListItem',
    zOpenApi.object({
      data: zOpenApi.array(ClientContractLineResource),
      total: zOpenApi.number().int().nonnegative(),
    }),
  );
  const ClientContractLineListEnvelope = registerSuccessEnvelope(
    registry,
    'ClientContractLineListEnvelope',
    ClientContractLineListItem,
  );
  const ClientContractLineEnvelope = registerSuccessEnvelope(
    registry,
    'ClientContractLineEnvelope',
    ClientContractLineResource,
  );

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients',
    summary: 'List clients',
    description: 'Inherited ApiBaseController list route for clients. Requires API-key auth and client:read permission.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ClientListQuery },
    responses: {
      200: { description: 'Paginated clients returned.', schema: PaginatedClientEnvelope },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      500: { description: 'Unexpected client listing failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/clients',
    summary: 'Create client',
    description: 'Inherited ApiBaseController create route for clients. Requires API-key auth and client:create permission. Billing values other than the new-client defaults (billing_cycle monthly, auto_invoice false) also need billing:update; without it the client is created with default billing settings and data.warnings names the fields that were not saved.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: ClientBody } },
    responses: {
      201: { description: 'Client created. data.warnings is present only when supplied values were not saved.', schema: ClientCreateEnvelope },
      400: { description: 'Invalid request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client create.', schema: ApiError },
      500: { description: 'Unexpected client creation failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}',
    summary: 'Get client',
    description: 'Inherited ApiBaseController get route for one client_id.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam },
    responses: {
      200: { description: 'Client returned.', schema: ClientEnvelope },
      400: { description: 'Invalid client id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client retrieval failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/clients/{id}',
    summary: 'Update client',
    description: 'Updates client fields for one client_id. email, phone_no, and address are location fields and must be managed through /api/v1/clients/{id}/locations.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam, body: { schema: ClientUpdateBody.partial() } },
    responses: {
      200: { description: 'Client updated.', schema: ClientEnvelope },
      400: { description: 'Invalid client id or request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client update failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/clients/{id}',
    summary: 'Delete client',
    description: 'Inherited ApiBaseController delete route for one client_id.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam },
    responses: {
      204: { description: 'Client deleted.', emptyBody: true },
      400: { description: 'Invalid client id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client delete.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client deletion failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'delete' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/stats',
    summary: 'Get client stats',
    description: 'Client statistics route with explicit API-key validation and client:read permission check.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Client stats returned.', schema: ClientStatsEnvelope },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      500: { description: 'Unexpected client stats failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}/contacts',
    summary: 'List contacts for client',
    description: 'Returns paginated contacts filtered by client_id after client existence check. Each row carries work_arrangement, locations[] and contact_groups[]; accepts the same location_id and work_arrangement filters as /api/v1/contacts (a client_id in the query is ignored — the path wins).',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam, query: ContactListQuery },
    responses: {
      200: { description: 'Client contacts returned.', schema: PaginatedContactEnvelope },
      400: { description: 'Invalid client id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client contacts failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}/locations',
    summary: 'List client locations',
    description: 'Returns locations associated with client_id after client existence check. Each row carries contact_count: how many contacts work at that location, which is also why deleting it would be refused.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam },
    responses: {
      200: { description: 'Client locations returned.', schema: ClientLocationsEnvelope },
      400: { description: 'Invalid client id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client locations failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read', 'x-deprecated-route-commented': true },
    edition: 'both',
  });

  // --- Client merge (absorbing a client as a billing profile) --------------

  const ClientMergeIdParams = registry.registerSchema(
    'ClientMergeIdParams',
    zOpenApi.object({ id: zOpenApi.string().guid() }),
  );
  const BillingProfileContactsParams = registry.registerSchema(
    'BillingProfileContactsParams',
    zOpenApi.object({
      id: zOpenApi.string().guid(),
      profileId: zOpenApi.string().guid(),
    }),
  );

  const ClientMergePreviewBody = registry.registerSchema(
    'ClientMergePreviewBody',
    zOpenApi.object({
      source_client_id: zOpenApi.string().guid().describe('The client that would be absorbed.'),
    }),
  );

  const ClientMergePreviewResource = registry.registerSchema(
    'ClientMergePreviewResource',
    zOpenApi.object({
      sourceClientId: zOpenApi.string().guid(),
      sourceClientName: zOpenApi.string(),
      targetClientId: zOpenApi.string().guid(),
      targetClientName: zOpenApi.string(),
      blockers: zOpenApi.array(zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        i18nKey: zOpenApi.string(),
      })).describe('Non-empty means the merge would be refused.'),
      profiles: zOpenApi.array(zOpenApi.object({
        billingProfileId: zOpenApi.string().guid(),
        currentName: zOpenApi.string(),
        mergedName: zOpenApi.string().describe('The name the profile takes on the destination client.'),
        isDefault: zOpenApi.boolean(),
        isActive: zOpenApi.boolean(),
      })),
      movedDefaultProfileId: zOpenApi.string().guid().nullable(),
      counts: zOpenApi.record(zOpenApi.string(), zOpenApi.number()).describe('Rows that would move, by entity label.'),
      contacts: zOpenApi.array(zOpenApi.object({
        contactNameId: zOpenApi.string().guid(),
        fullName: zOpenApi.string(),
        email: zOpenApi.string().nullable(),
        suggestedBillingProfileId: zOpenApi.string().guid().nullable(),
      })),
      contracts: zOpenApi.array(zOpenApi.object({
        clientContractId: zOpenApi.string().guid(),
        contractName: zOpenApi.string().nullable(),
        startDate: zOpenApi.string(),
        endDate: zOpenApi.string().nullable(),
        billingProfileId: zOpenApi.string().guid().nullable(),
        isActive: zOpenApi.boolean(),
        suggestedChoice: zOpenApi.enum(['original', 'cutover']),
        suggestedCutoverDate: zOpenApi.string(),
      })),
      billingCycleChanges: zOpenApi.array(zOpenApi.object({
        previousBillingCycle: zOpenApi.enum(BILLING_CYCLES),
        billingCycle: zOpenApi.enum(BILLING_CYCLES),
        linesAffected: zOpenApi.number().describe('Active contract lines that move from the one cycle to the other.'),
        clientCadenceLineCount: zOpenApi.number()
          .describe('Those among them with a rate per period. The rate is not converted: each charges its full amount once per new period.'),
        shortFirstPeriod: zOpenApi.object({
          lineCount: zOpenApi.number(),
          start: zOpenApi.string(),
          end: zOpenApi.string().describe('Exclusive.'),
        }).nullable()
          .describe('The earliest first period cut short by service already billed. It still charges the full rate. Worked out for contracts that keep their original dates.'),
      })).describe('Contract lines of the source client that bill on another cycle after the merge. A moved profile is no longer the default, so its billing cycle applies only if it bills separately; otherwise its lines follow the default profile of this client. Empty when nothing changes.'),
      assets: zOpenApi.object({
        total: zOpenApi.number().describe('Assets that would move to the destination client.'),
        byRmmOrganization: zOpenApi.array(zOpenApi.object({
          provider: zOpenApi.string(),
          integrationId: zOpenApi.string().guid(),
          externalOrganizationId: zOpenApi.string(),
          externalOrganizationName: zOpenApi.string().nullable(),
          deviceCount: zOpenApi.number(),
        })),
        groups: zOpenApi.number().describe('Asset groups (bundles and shared workspaces) that would move.'),
      }),
      billingChoice: zOpenApi.object({
        unstampedTickets: zOpenApi.number(),
        unstampedProjects: zOpenApi.number(),
        unstampedAssets: zOpenApi.number(),
        unstampedRmmMappings: zOpenApi.number(),
      }).describe('Rows with no billing profile — what `billing_strategy` decides the fate of.'),
      visibilityGroupRenames: zOpenApi.array(zOpenApi.object({
        groupId: zOpenApi.string().guid(),
        from: zOpenApi.string(),
        to: zOpenApi.string(),
      })),
      unrestrictedPortalUserIds: zOpenApi.array(zOpenApi.string().guid())
        .describe('Portal users of the source that currently see every billing profile.'),
      externalMappings: zOpenApi.array(zOpenApi.object({
        mappingId: zOpenApi.string(),
        integrationType: zOpenApi.string(),
        algaEntityType: zOpenApi.string(),
        externalEntityId: zOpenApi.string(),
        externalRealmId: zOpenApi.string().nullable(),
        targetAlreadyMapped: zOpenApi.boolean(),
      })),
    }),
  );

  const ClientMergeBody = registry.registerSchema(
    'ClientMergeBody',
    zOpenApi.object({
      source_client_id: zOpenApi.string().guid(),
      contact_assignments: zOpenApi.array(zOpenApi.object({
        contact_name_id: zOpenApi.string().guid(),
        billing_profile_id: zOpenApi.string().guid(),
        is_manager: zOpenApi.boolean().optional(),
        can_view_profile_tickets: zOpenApi.boolean().optional(),
      })).optional(),
      contract_decisions: zOpenApi.array(zOpenApi.object({
        client_contract_id: zOpenApi.string().guid(),
        choice: zOpenApi.enum(['original', 'cutover']),
        cutover_date: zOpenApi.string().nullable().optional(),
      })).optional(),
      pin_portal_grants: zOpenApi.boolean().optional()
        .describe('Defaults to true: records the billing segments unrestricted portal users have today.'),
      external_remap_choices: zOpenApi.array(zOpenApi.object({
        mapping_id: zOpenApi.string(),
        apply: zOpenApi.boolean(),
      })).optional(),
      billing_strategy: zOpenApi.enum(['source_profile', 'target_default']).optional()
        .describe("F099: what happens to tickets, projects, assets and RMM mappings that carry no billing profile. `source_profile` (the default) stamps them with the moved default profile; `target_default` leaves them unattributed so they fall through to the destination client's default. Billing history (invoices, cycles, payments, credits, tax settings) is stamped either way."),
    }),
  );

  const ClientMergeResource = registry.registerSchema(
    'ClientMergeResource',
    zOpenApi.object({
      merge_id: zOpenApi.string().guid(),
      source_client_id: zOpenApi.string().guid(),
      target_client_id: zOpenApi.string().guid(),
      moved_profile_ids: zOpenApi.array(zOpenApi.string().guid()),
      moved_default_profile_id: zOpenApi.string().guid().nullable(),
      counts: zOpenApi.record(zOpenApi.string(), zOpenApi.number()),
      remapped_external_mapping_ids: zOpenApi.array(zOpenApi.string()),
      skipped_external_mapping_ids: zOpenApi.array(zOpenApi.string()),
      billing_strategy: zOpenApi.enum(['source_profile', 'target_default'])
        .describe('The strategy actually applied, as recorded on client_merges.'),
    }),
  );

  const BillingProfileContactResource = registry.registerSchema(
    'BillingProfileContactResource',
    zOpenApi.object({
      contact_name_id: zOpenApi.string().guid(),
      full_name: zOpenApi.string(),
      email: zOpenApi.string().nullable(),
      is_manager: zOpenApi.boolean(),
      can_view_profile_tickets: zOpenApi.boolean()
        .describe('Lets this contact see every ticket attributed to the profile in the client portal.'),
    }),
  );

  const BillingProfileContactsBody = registry.registerSchema(
    'BillingProfileContactsBody',
    zOpenApi.object({
      contacts: zOpenApi.array(zOpenApi.object({
        contact_name_id: zOpenApi.string().guid(),
        is_manager: zOpenApi.boolean().optional(),
        can_view_profile_tickets: zOpenApi.boolean().optional(),
      })).describe('Replaces the profile\'s contact list; omitting a contact removes it.'),
    }),
  );

  const ClientMergePreviewEnvelope = registerSuccessEnvelope(
    registry, 'ClientMergePreviewEnvelope', ClientMergePreviewResource);
  const ClientMergeEnvelope = registerSuccessEnvelope(
    registry, 'ClientMergeEnvelope', ClientMergeResource);
  const BillingProfileContactsEnvelope = registerArrayEnvelope(
    registry, 'BillingProfileContactsEnvelope', BillingProfileContactResource);

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/clients/{id}/merge/preview',
    summary: 'Preview a client merge',
    description:
      'Dry run of absorbing source_client_id into this client as a billing profile. Writes nothing; returns the profiles that would move, per-entity row counts, the contacts and contracts needing a decision, the contract lines whose billing cycle would change and with it what they charge, the portal users whose billing-segment access would widen, the accounting mappings that would need re-pointing, and any blockers.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientMergeIdParams, body: { schema: ClientMergePreviewBody } },
    responses: {
      200: { description: 'Merge preview returned.', schema: ClientMergePreviewEnvelope },
      400: { description: 'Invalid client id or request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected merge preview failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/clients/{id}/merge',
    summary: 'Merge a client into this one',
    description:
      'Absorbs source_client_id into this client as a billing profile. The source\'s billing profiles are re-parented keeping their ids, so invoices, billing cycles, payment methods, credits and tax settings follow them; tickets, contacts, projects, assets, contracts, locations and portal visibility groups move to this client. Contract lines that bill on another cycle afterwards keep their rate per period, and their unbilled periods are rebuilt; the merge preview lists them in billingCycleChanges. The source client is archived with a forwarding marker. Irreversible. Requires client update and delete.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientMergeIdParams, body: { schema: ClientMergeBody } },
    responses: {
      200: { description: 'Merge completed.', schema: ClientMergeEnvelope },
      400: { description: 'Invalid payload, or the merge was refused (blockers are returned as validation details).', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update or delete.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected merge failure.', schema: ApiError },
    },
    extensions: {
      'x-tenant-scoped': true,
      'x-rbac-resource': 'client',
      'x-rbac-action': 'update',
      // Irreversible and it retires a client: an agent must not run this
      // unattended, whatever the prompt says. The spec generator nests route
      // extensions under `extensions`, so the MCP registry reads the flag from
      // the curated override in ee/docs/api-registry/clients.json instead;
      // clientMerge.contract.test.ts asserts both stay true together.
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}/billing-profiles/{profileId}/contacts',
    summary: 'List billing profile contacts',
    description:
      'Returns the contacts attached to a billing profile, with the manager designation and the separate grant that lets a contact see every ticket attributed to the profile in the client portal.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: BillingProfileContactsParams },
    responses: {
      200: { description: 'Billing profile contacts returned.', schema: BillingProfileContactsEnvelope },
      400: { description: 'Invalid client or profile id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client read.', schema: ApiError },
      404: { description: 'Billing profile not found for this client.', schema: ApiError },
      500: { description: 'Unexpected billing profile contacts failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/clients/{id}/billing-profiles/{profileId}/contacts',
    summary: 'Replace billing profile contacts',
    description:
      'Replaces the profile\'s contact list. At most one contact may be the manager. can_view_profile_tickets is a separate opt-in and defaults to false, so naming a manager never widens what they can read.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: BillingProfileContactsParams, body: { schema: BillingProfileContactsBody } },
    responses: {
      200: { description: 'Billing profile contacts replaced.', schema: BillingProfileContactsEnvelope },
      400: { description: 'Invalid payload, a second manager, or a contact from another client.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Billing profile not found for this client.', schema: ApiError },
      500: { description: 'Unexpected billing profile contacts failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  const ClientNotesResponse = registry.registerSchema(
    'ClientNotesResponse',
    zOpenApi.object({
      data: zOpenApi.object({
        document: zOpenApi.unknown().optional().nullable().describe('The linked notes document row, or null when the client has no notes.'),
        blockData: zOpenApi.unknown().optional().nullable().describe('BlockNote block array for the notes body, or null.'),
        lastUpdated: zOpenApi.string().nullable().describe('ISO timestamp of the last notes update, or null.'),
      }),
    }),
  );
  const ClientNotesUpdateBody = registry.registerSchema(
    'ClientNotesUpdateBody',
    zOpenApi.object({
      blockData: zOpenApi.unknown().optional().describe('Full BlockNote block array (or its JSON string). Replaces the existing notes document.'),
    }),
  );
  const clientNotesErrs = {
    400: { description: 'Invalid client id or request payload.', schema: ApiError },
    401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
    403: { description: 'Permission denied for client resource action.', schema: ApiError },
    404: { description: 'Client not found.', schema: ApiError },
    500: { description: 'Unexpected client notes failure.', schema: ApiError },
  };

  registry.registerRoute({
    method: 'get', path: '/api/v1/clients/{id}/notes',
    summary: 'Get client notes',
    description: 'Returns the BlockNote content of the client notes document (the rich-text notes shown on the client page), or null fields when no notes exist.',
    tags: [clientTag], security: [{ ApiKeyAuth: [] }], request: { params: ClientIdParam },
    responses: { 200: { description: 'Client notes content.', schema: ClientNotesResponse }, ...clientNotesErrs },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'put', path: '/api/v1/clients/{id}/notes',
    summary: 'Update client notes',
    description: 'Creates or replaces the BlockNote notes document linked to the client. Send the full block array; partial updates are not merged. Returns the document id.',
    tags: [clientTag], security: [{ ApiKeyAuth: [] }], request: { params: ClientIdParam, body: { schema: ClientNotesUpdateBody } },
    responses: { 200: { description: 'Notes saved.', schema: zOpenApi.object({ data: zOpenApi.object({ document_id: zOpenApi.string().guid() }) }) }, ...clientNotesErrs },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'delete', path: '/api/v1/clients/{id}/notes',
    summary: 'Delete client notes',
    description: 'Unlinks the notes document from the client. Pass delete_document=true to also hard-delete the document and its block content.',
    tags: [clientTag], security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam, query: zOpenApi.object({ delete_document: zOpenApi.enum(['true', 'false']).optional() }) },
    responses: { 200: { description: 'Notes unlinked/deleted.', schema: zOpenApi.object({ message: zOpenApi.string() }) }, ...clientNotesErrs },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/clients/{id}/locations',
    summary: 'Create client location',
    description: 'Creates a location row for client_id after validation and client existence check.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientIdParam, body: { schema: ClientLocationBody } },
    responses: {
      201: { description: 'Client location created.', schema: ClientLocationEnvelope },
      400: { description: 'Invalid client id or request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Client not found.', schema: ApiError },
      500: { description: 'Unexpected client location creation failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update', 'x-deprecated-route-commented': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/clients/{id}/locations/{locationId}',
    summary: 'Update client location',
    description: 'Updates one location of client_id. This is where a client\'s phone, email and address are edited; PUT /api/v1/clients/{id} rejects those fields. Promoting is_default demotes the previous default; the last active location cannot lose its default flag.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientLocationIdParams, body: { schema: ClientLocationBody.partial().extend({ email: zOpenApi.string().email().nullable().optional().describe('null clears the email') }) } },
    responses: {
      200: { description: 'Client location updated.', schema: ClientLocationEnvelope },
      400: { description: 'Invalid ids or request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Client or location not found.', schema: ApiError },
      409: { description: 'Default-location rule violated.', schema: ApiError },
      500: { description: 'Unexpected client location update failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/clients/{id}/locations/{locationId}',
    summary: 'Delete client location',
    description: 'Deletes one location of client_id. Refused while tickets or other records still reference it.',
    tags: [clientTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientLocationIdParams },
    responses: {
      204: { description: 'Client location deleted.', emptyBody: true },
      400: { description: 'Invalid ids.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Client or location not found.', schema: ApiError },
      409: { description: 'Location still referenced by other records.', schema: ApiError },
      500: { description: 'Unexpected client location deletion failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contacts',
    summary: 'List contacts',
    description: 'Inherited ApiBaseController list route for contacts. Each row carries work_arrangement (on_site | hybrid | remote), contact_groups[] and locations[] — the client locations the person works at, primary first, with the address fields read through from the client. Filterable by location_id (contacts linked to that location in any role) and work_arrangement.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ContactListQuery },
    responses: {
      200: { description: 'Paginated contacts returned.', schema: PaginatedContactEnvelope },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact read.', schema: ApiError },
      500: { description: 'Unexpected contact listing failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contacts',
    summary: 'Create contact',
    description: 'Inherited ApiBaseController create route for contacts. Accepts work_arrangement and locations[{location_id, is_primary}]; every location must belong to the contact\'s client (a location of another client returns 400 contact_location_client_mismatch) and at most one may be primary. A single link is made primary automatically.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: ContactBody } },
    responses: {
      201: { description: 'Contact created.', schema: ContactEnvelope },
      400: { description: 'Invalid request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact create.', schema: ApiError },
      500: { description: 'Unexpected contact creation failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'create' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contacts/{id}',
    summary: 'Get contact',
    description: 'Inherited ApiBaseController get route for one contact_name_id. Carries work_arrangement, contact_groups[] and locations[] (location_id, location_name, is_primary, is_active and the address fields); an unlinked contact returns an empty array.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContactIdParam },
    responses: {
      200: { description: 'Contact returned.', schema: ContactEnvelope },
      400: { description: 'Invalid contact id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact read.', schema: ApiError },
      404: { description: 'Contact not found.', schema: ApiError },
      500: { description: 'Unexpected contact retrieval failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/contacts/{id}',
    summary: 'Update contact',
    description: 'Inherited ApiBaseController update route for one contact_name_id. work_arrangement and locations[] behave as on create; locations omitted leaves the links untouched, an empty array removes them all, and changing client_id removes them (a location never crosses clients). Changing client_id also takes the contact out of its contact groups; removedGroups names them. A different email replaces the primary address and drops the old one unless it is re-sent in additional_email_addresses (sending one of the contact\'s own additional addresses with no additional_email_addresses in the body promotes it and keeps the old primary as an additional row, leaving the contact\'s other addresses alone); an address already used by another contact is refused.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContactIdParam, body: { schema: ContactUpdateBody } },
    responses: {
      200: { description: 'Contact updated.', schema: ContactEnvelope },
      400: { description: 'Invalid contact id or request payload.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact update.', schema: ApiError },
      404: { description: 'Contact not found.', schema: ApiError },
      500: { description: 'Unexpected contact update failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  const ContactAvatarResult = registry.registerSchema(
    'ContactAvatarResult',
    zOpenApi.object({
      data: zOpenApi.object({
        success: zOpenApi.boolean(),
        message: zOpenApi.string(),
        avatarUrl: zOpenApi.string().nullable().optional(),
      }),
    }),
  );
  registry.registerRoute({
    method: 'post',
    path: '/api/v1/contacts/{id}/avatar',
    summary: 'Upload contact avatar',
    description: 'Replaces the contact\'s avatar from the multipart form field `avatar`. Same storage path as the web contact page.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContactIdParam, body: { schema: zOpenApi.object({ avatar: zOpenApi.string().describe('Multipart file field name expected by controller: avatar.') }) } },
    responses: {
      200: { description: 'Avatar stored.', schema: ContactAvatarResult },
      400: { description: 'Missing file or invalid id.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact update.', schema: ApiError },
      404: { description: 'Contact not found.', schema: ApiError },
      500: { description: 'Unexpected avatar upload failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'update' },
    edition: 'both',
  });
  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contacts/{id}/avatar',
    summary: 'Delete contact avatar',
    description: 'Removes the contact\'s avatar.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContactIdParam },
    responses: {
      200: { description: 'Avatar removed.', schema: ContactAvatarResult },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact update.', schema: ApiError },
      404: { description: 'Contact not found.', schema: ApiError },
      500: { description: 'Unexpected avatar deletion failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'update' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/contacts/{id}',
    summary: 'Delete contact',
    description: 'Inherited ApiBaseController delete route for one contact_name_id.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ContactIdParam },
    responses: {
      204: { description: 'Contact deleted.', emptyBody: true },
      400: { description: 'Invalid contact id format.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact delete.', schema: ApiError },
      404: { description: 'Contact not found.', schema: ApiError },
      500: { description: 'Unexpected contact deletion failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'delete' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contacts/search',
    summary: 'Search contacts',
    description: 'Runs advanced contact search with explicit API-key auth and contact:read permission check. Rows carry work_arrangement, locations[] and contact_groups[] like the list response.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ContactSearchQuery },
    responses: {
      200: { description: 'Contact search results returned.', schema: ContactSearchEnvelope },
      400: { description: 'Invalid search query.', schema: ApiError },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact read.', schema: ApiError },
      500: { description: 'Unexpected contact search failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contacts/export',
    summary: 'Export contacts',
    description: 'Exports contacts as CSV or JSON using explicit API-key auth and contact:read permission. CSV gains Work Arrangement, Locations ("Warehouse; Head office") and Primary Location columns; JSON rows carry work_arrangement and locations[].',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ContactExportQuery },
    responses: {
      200: { description: 'Contact export response. CSV format returns text/csv body; JSON format returns standard API envelope.', schema: ContactExportEnvelope },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact read.', schema: ApiError },
      500: { description: 'Unexpected contact export failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'read', 'x-returns-csv-when-format-csv': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/contacts/stats',
    summary: 'Get contact stats',
    description: 'Returns contact statistics using explicit API-key auth and contact:read permission.',
    tags: [contactTag],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Contact stats returned.', schema: ContactStatsEnvelope },
      401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
      403: { description: 'Permission denied for contact read.', schema: ApiError },
      500: { description: 'Unexpected contact stats failure.', schema: ApiError },
    },
    extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': 'read' },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/client-contract-lines',
    summary: 'List client contract lines',
    description:
      'Lists client contract lines — contract_lines rows that belong to client contracts (joined via contract_id), with the owning client_id and client_contract_id surfaced. Supports client_id, contract_line_id, service_category, is_active, has_custom_rate, and start/end-date-range filters plus page/limit pagination. Authenticated and tenant-scoped via withApiKeyRouteAuth. Requires billing:read.',
    tags: [contractTag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: ClientContractLineQuery },
    responses: {
      200: { description: 'Paginated client contract lines returned.', schema: ClientContractLineListEnvelope },
      400: { description: 'Invalid query parameters.', schema: ApiError },
      401: { description: 'x-api-key missing/invalid.', schema: ApiError },
      403: { description: 'Permission denied: billing:read is required.', schema: ApiError },
      500: { description: 'Unhandled failure.', schema: ApiError },
    },
    extensions: {
      'x-tenant-scoped': true,
      'x-request-context-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/client-contract-lines',
    summary: 'Assign contract line to client',
    description: 'Assigns one contract line to a client by cloning a template line into the client contract, using createClientContractLineSchema validation. A template line that invoices on the client billing schedule at a frequency other than the billing cycle it would bill on requires divergent_frequency_resolution; without it the request is refused (400) and nothing is written. Authenticated and tenant-scoped via withApiKeyRouteAuth. Requires billing:create.',
    tags: [contractTag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: ClientContractLineBody } },
    responses: {
      201: { description: 'Client contract line assignment created.', schema: ClientContractLineEnvelope },
      400: { description: 'Invalid request payload.', schema: ApiError },
      401: { description: 'x-api-key missing/invalid.', schema: ApiError },
      403: { description: 'Permission denied: billing:create is required.', schema: ApiError },
      500: { description: 'Unhandled assignment failure.', schema: ApiError },
    },
    extensions: {
      'x-tenant-scoped': true,
      'x-request-context-required': true,
      'x-id-provenance': { client_contract_line_id: 'contract_lines.contract_line_id (client-owned line model)' },
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/client-contract-lines/{id}',
    summary: 'Unassign contract line from client',
    description: 'A contract line can be removed on and after the date it is invoiced through, once every service period with a fee that has ended is invoiced; an invoice of any status counts, so delete a draft first to remove a line it bills ahead. To remove a line without invoicing its finished periods, send discard_unbilled_periods=true: their fees are given up for good. The line is deactivated, not deleted, and later invoices leave it out, including approved time and usage already assigned to the line and not yet invoiced: Billing > Automatic Invoices lists that work as not billed until the line is active again. Prepaid hours already paid for on the line stay usable: they cover work on its services that no active contract line covers, until they are used up or expire. Removing a line that is already inactive answers 204 and changes nothing. Authenticated and tenant-scoped via withApiKeyRouteAuth. Requires billing:update, and also billing:delete when discard_unbilled_periods=true.',
    tags: [contractTag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientContractLineIdParam, query: RemoveContractLineQuery },
    responses: {
      204: { description: 'Client contract line unassigned.', emptyBody: true },
      400: { description: 'Invalid assignment id format or query parameter.', schema: ApiError },
      401: { description: 'x-api-key missing/invalid.', schema: ApiError },
      403: { description: 'Permission denied: billing:update is required, and billing:delete as well when discard_unbilled_periods=true.', schema: ApiError },
      404: { description: 'Client contract line not found.', schema: ApiError },
      409: { description: 'Nothing was changed. error.details.reason is INVOICED_THROUGH (the line is invoiced through error.details.date), UNBILLED_PERIODS (service periods with a fee that ended by error.details.date are not invoiced), ACTIVE_BUCKET_USAGE (its bucket of hours has usage in a period that ends on error.details.date) or SHARED_BY_ASSIGNMENTS (its contract has more than one active assignment for this client).', schema: ApiError },
      500: { description: 'Unexpected failure.', schema: ApiError },
    },
    extensions: {
      'x-tenant-scoped': true,
      'x-request-context-required': true,
    },
    edition: 'both',
  });
}
