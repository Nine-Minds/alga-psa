import { ApiOpenApiRegistry, zOpenApi } from '../registry';

/**
 * Software licenses REST API OpenAPI routes
 * (plan 2026-11-09-asset-checkout-parity, F045, F046, F051 / S15).
 */
export function registerLicenseRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Licenses';

  const LicenseIdParams = registry.registerSchema(
    'LicenseIdParams',
    zOpenApi.object({
      id: zOpenApi.string().uuid().describe('Software license UUID from software_licenses.license_id.'),
    }),
  );

  const LicenseSeatCheckInParams = registry.registerSchema(
    'LicenseSeatCheckInParams',
    zOpenApi.object({
      id: zOpenApi.string().uuid().describe('Software license UUID from software_licenses.license_id.'),
      checkoutId: zOpenApi.string().uuid().describe('Seat checkout UUID from checkouts.checkout_id.'),
    }),
  );

  const LicenseListQuery = registry.registerSchema(
    'LicenseListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional().describe('Page number. Defaults to 1.'),
      limit: zOpenApi.string().optional().describe('Page size, 1 through 100. Defaults to 25.'),
      client_id: zOpenApi.string().uuid().optional().describe('Filter to licenses owned by this client.'),
      software_id: zOpenApi.string().uuid().optional().describe('Filter to licenses linked to this software catalog entry.'),
      vendor_id: zOpenApi.string().uuid().optional().describe('Filter to licenses purchased from this vendor.'),
      search: zOpenApi.string().optional().describe('Case-insensitive substring match against license name, manufacturer, order number, licensee, client, software, or vendor.'),
      reassignable: zOpenApi.enum(['true', 'false']).optional().describe('Filter by whether seats can be reassigned after check-in.'),
    }),
  );

  const LicenseSeatsQuery = registry.registerSchema(
    'LicenseSeatsQuery',
    zOpenApi.object({
      status: zOpenApi
        .enum(['open', 'closed', 'all'])
        .optional()
        .describe('Seat checkout status filter. Defaults to open.'),
    }),
  );

  const CreateLicenseBody = registry.registerSchema(
    'CreateLicenseRequest',
    zOpenApi.object({
      name: zOpenApi.string().min(1).max(255).describe('Display name of the software license.'),
      client_id: zOpenApi.string().uuid().nullable().optional().describe('Owning client UUID, or null for an MSP-internal license.'),
      software_id: zOpenApi.string().uuid().nullable().optional().describe('Optional software_catalog.software_id link.'),
      manufacturer: zOpenApi.string().max(255).nullable().optional(),
      vendor_id: zOpenApi.string().uuid().nullable().optional().describe('Optional vendors.vendor_id link.'),
      seats: zOpenApi.number().int().min(1).optional().describe('Total seat count (>= 1). Defaults to 1.'),
      product_key: zOpenApi
        .string()
        .max(4096)
        .nullable()
        .optional()
        .describe('Optional software product key. Stored exclusively in the tenant secret provider and never returned in plaintext on create, update, list, or detail responses.'),
      licensed_to_name: zOpenApi.string().max(255).nullable().optional(),
      licensed_to_email: zOpenApi.string().max(320).nullable().optional(),
      purchase_date: zOpenApi.string().nullable().optional().describe('ISO 8601 date or timestamp.'),
      purchase_cost: zOpenApi.number().int().min(0).nullable().optional().describe('Purchase cost in minor units (e.g. cents).'),
      purchase_cost_currency: zOpenApi.string().max(3).nullable().optional().describe('3-letter ISO 4217 currency code.'),
      order_number: zOpenApi.string().max(255).nullable().optional(),
      expiration_date: zOpenApi.string().nullable().optional().describe('ISO 8601 date or timestamp.'),
      termination_date: zOpenApi.string().nullable().optional().describe('ISO 8601 date or timestamp.'),
      notes: zOpenApi.string().max(5000).nullable().optional(),
      reassignable: zOpenApi.boolean().optional().describe('Whether checked-out seats may be checked back in and reassigned. Defaults to true.'),
      requires_acceptance: zOpenApi.boolean().optional().describe('Default acceptance requirement for seat checkouts. Defaults to false.'),
    }),
  );

  const UpdateLicenseBody = registry.registerSchema(
    'UpdateLicenseRequest',
    zOpenApi.object({
      name: zOpenApi.string().min(1).max(255).optional(),
      client_id: zOpenApi.string().uuid().nullable().optional().describe('Owning client UUID (cannot be changed while seats are checked out).'),
      software_id: zOpenApi.string().uuid().nullable().optional(),
      manufacturer: zOpenApi.string().max(255).nullable().optional(),
      vendor_id: zOpenApi.string().uuid().nullable().optional(),
      seats: zOpenApi.number().int().min(1).optional().describe('Total seat count (cannot be reduced below seats_used).'),
      product_key: zOpenApi
        .string()
        .max(4096)
        .nullable()
        .optional()
        .describe('Omit to keep existing product key unchanged; pass null or empty string to delete it; pass a non-empty string to set or rotate it.'),
      licensed_to_name: zOpenApi.string().max(255).nullable().optional(),
      licensed_to_email: zOpenApi.string().max(320).nullable().optional(),
      purchase_date: zOpenApi.string().nullable().optional(),
      purchase_cost: zOpenApi.number().int().min(0).nullable().optional(),
      purchase_cost_currency: zOpenApi.string().max(3).nullable().optional(),
      order_number: zOpenApi.string().max(255).nullable().optional(),
      expiration_date: zOpenApi.string().nullable().optional(),
      termination_date: zOpenApi.string().nullable().optional(),
      notes: zOpenApi.string().max(5000).nullable().optional(),
      reassignable: zOpenApi.boolean().optional(),
      requires_acceptance: zOpenApi.boolean().optional(),
    }),
  );

  const CheckOutLicenseSeatBody = registry.registerSchema(
    'CheckOutLicenseSeatRequest',
    zOpenApi.object({
      holder: zOpenApi.object({
        kind: zOpenApi.enum(['contact', 'user', 'asset']).describe('Holder kind allowed for license seats.'),
        id: zOpenApi.string().uuid().describe('UUID of the contact, MSP user, or asset receiving the seat.'),
      }),
      expected_checkin_at: zOpenApi.string().nullable().optional().describe('Optional ISO 8601 expected check-in timestamp.'),
      checkout_note: zOpenApi.string().max(2000).nullable().optional(),
      requires_acceptance: zOpenApi.boolean().optional(),
      source: zOpenApi
        .enum(['manual', 'api', 'rmm', 'bundle', 'import', 'merge', 'system', 'request', 'receiving', 'delivery', 'staging'])
        .optional()
        .describe('Checkout source. Defaults to api for REST requests.'),
    }),
  );

  const CheckInLicenseSeatBody = registry.registerSchema(
    'CheckInLicenseSeatRequest',
    zOpenApi.object({
      checkin_note: zOpenApi.string().max(2000).nullable().optional(),
    }),
  );

  const LicenseView = registry.registerSchema(
    'SoftwareLicense',
    zOpenApi.object({
      tenant: zOpenApi.string().uuid(),
      license_id: zOpenApi.string().uuid(),
      name: zOpenApi.string(),
      client_id: zOpenApi.string().uuid().nullable(),
      software_id: zOpenApi.string().uuid().nullable(),
      manufacturer: zOpenApi.string().nullable(),
      vendor_id: zOpenApi.string().uuid().nullable(),
      seats: zOpenApi.number().int(),
      seats_used: zOpenApi.number().int(),
      seats_available: zOpenApi.number().int(),
      has_product_key: zOpenApi.boolean().describe('True when a product key is stored in the tenant secret provider.'),
      product_key_masked: zOpenApi
        .string()
        .nullable()
        .describe('Masked preview of the stored product key (plaintext is never returned here).'),
      client_name: zOpenApi.string().nullable(),
      software_name: zOpenApi.string().nullable(),
      vendor_name: zOpenApi.string().nullable(),
      licensed_to_name: zOpenApi.string().nullable(),
      licensed_to_email: zOpenApi.string().nullable(),
      purchase_date: zOpenApi.string().nullable(),
      purchase_cost: zOpenApi.number().int().nullable(),
      purchase_cost_currency: zOpenApi.string().nullable(),
      order_number: zOpenApi.string().nullable(),
      expiration_date: zOpenApi.string().nullable(),
      termination_date: zOpenApi.string().nullable(),
      notes: zOpenApi.string().nullable(),
      reassignable: zOpenApi.boolean(),
      requires_acceptance: zOpenApi.boolean(),
      created_at: zOpenApi.string(),
      updated_at: zOpenApi.string(),
    }),
  );

  const LicenseSeat = registry.registerSchema(
    'SoftwareLicenseSeat',
    zOpenApi.object({
      tenant: zOpenApi.string().uuid(),
      checkout_id: zOpenApi.string().uuid(),
      item_kind: zOpenApi.literal('license'),
      item_id: zOpenApi.string().uuid(),
      quantity: zOpenApi.number().int(),
      holder_kind: zOpenApi.enum(['contact', 'user', 'asset']),
      holder_id: zOpenApi.string().uuid(),
      holder_name: zOpenApi.string().nullable(),
      holder_email: zOpenApi.string().nullable().optional(),
      client_id: zOpenApi.string().uuid(),
      checked_out_at: zOpenApi.string(),
      checked_out_by: zOpenApi.string().uuid().nullable(),
      checked_out_by_name: zOpenApi.string().nullable().optional(),
      expected_checkin_at: zOpenApi.string().nullable(),
      checked_in_at: zOpenApi.string().nullable(),
      checked_in_by: zOpenApi.string().uuid().nullable(),
      checked_in_by_name: zOpenApi.string().nullable().optional(),
      checkout_note: zOpenApi.string().nullable(),
      checkin_note: zOpenApi.string().nullable(),
      source: zOpenApi.string(),
      state: zOpenApi.enum(['requested', 'open', 'closed', 'rejected']),
      acceptance_state: zOpenApi.enum(['not_required', 'pending', 'accepted', 'declined']),
    }),
  );

  const LicenseResponse = registry.registerSchema(
    'LicenseResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: LicenseView,
    }),
  );

  const LicenseListResponse = registry.registerSchema(
    'LicenseListResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: zOpenApi.array(LicenseView),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
      }),
    }),
  );

  const LicenseDeleteResponse = registry.registerSchema(
    'LicenseDeleteResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: zOpenApi.object({
        deleted: zOpenApi.boolean(),
        license_id: zOpenApi.string().uuid(),
      }),
    }),
  );

  const LicenseProductKeyRevealResponse = registry.registerSchema(
    'LicenseProductKeyRevealResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: zOpenApi.object({
        license_id: zOpenApi.string().uuid(),
        product_key: zOpenApi.string().nullable().describe('Plaintext product key from the tenant secret provider, or null if none is stored.'),
      }),
    }),
  );

  const LicenseSeatResponse = registry.registerSchema(
    'LicenseSeatResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: LicenseSeat,
    }),
  );

  const LicenseSeatListResponse = registry.registerSchema(
    'LicenseSeatListResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: zOpenApi.array(LicenseSeat),
    }),
  );

  const ErrorEnvelope = registry.registerSchema(
    'LicenseErrorResponse',
    zOpenApi.object({
      success: zOpenApi.boolean().optional(),
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const errors = {
    400: { description: 'Request body, query, or reference failed validation.', schema: ErrorEnvelope },
    401: { description: 'x-api-key is missing or invalid.', schema: ErrorEnvelope },
    403: { description: 'Caller lacks the required license permission or product access.', schema: ErrorEnvelope },
    404: { description: 'License, seat checkout, or holder not found in this tenant.', schema: ErrorEnvelope },
    500: { description: 'Unexpected error.', schema: ErrorEnvelope },
  };

  const conflict = {
    409: {
      description: 'Operation conflicts with current seat allocations or license reassignability rules.',
      schema: ErrorEnvelope,
    },
  };

  const ext = (action: 'create' | 'read' | 'update' | 'delete') => ({
    'x-tenant-scoped': true,
    'x-request-context-required': true,
    'x-rbac-resource': 'license',
    'x-rbac-action': action,
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/licenses',
    summary: 'List software licenses',
    description:
      'Returns paginated software licenses with seat usage counts and masked product key metadata. Plaintext product keys are never returned by this endpoint.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: LicenseListQuery },
    responses: {
      200: { description: 'Paginated list of software licenses.', schema: LicenseListResponse },
      ...errors,
    },
    extensions: ext('read'),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/licenses',
    summary: 'Create a software license',
    description:
      'Creates a software license record. If product_key is supplied, it is written exclusively to the tenant secret provider and returned only in masked form.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CreateLicenseBody } },
    responses: {
      201: { description: 'Software license created.', schema: LicenseResponse },
      ...errors,
    },
    extensions: { ...ext('create'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/licenses/{id}',
    summary: 'Get a software license',
    description:
      'Returns software license details, seat usage counts, and masked product key metadata. Plaintext product keys are never returned here; use GET /api/v1/licenses/{id}/product-key with license:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams },
    responses: {
      200: { description: 'Software license returned.', schema: LicenseResponse },
      ...errors,
    },
    extensions: { ...ext('read'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'patch',
    path: '/api/v1/licenses/{id}',
    summary: 'Update a software license',
    description:
      'Partially updates a software license. Omitting product_key preserves the stored secret; passing null or an empty string deletes it; passing a non-empty string sets or rotates it. Returns masked key metadata only.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams, body: { schema: UpdateLicenseBody } },
    responses: {
      200: { description: 'Software license updated.', schema: LicenseResponse },
      ...errors,
      ...conflict,
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/licenses/{id}',
    summary: 'Replace or update a software license',
    description:
      'Updates a software license using the same partial-update and product key semantics as PATCH /api/v1/licenses/{id}. Returns masked key metadata only.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams, body: { schema: UpdateLicenseBody } },
    responses: {
      200: { description: 'Software license updated.', schema: LicenseResponse },
      ...errors,
      ...conflict,
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/licenses/{id}',
    summary: 'Delete a software license',
    description:
      'Deletes a software license and removes any stored product key from the tenant secret provider. Refuses deletion with 409 CONFLICT while any seats remain checked out.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams },
    responses: {
      200: { description: 'Software license deleted.', schema: LicenseDeleteResponse },
      ...errors,
      ...conflict,
    },
    extensions: { ...ext('delete'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/licenses/{id}/product-key',
    summary: 'Reveal a software license product key',
    description:
      'Reveals the plaintext product key stored in the tenant secret provider. Requires license:update (license:read alone is refused with 403) and responds with Cache-Control: no-store.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams },
    responses: {
      200: { description: 'Plaintext product key returned with Cache-Control: no-store.', schema: LicenseProductKeyRevealResponse },
      ...errors,
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/licenses/{id}/seats',
    summary: 'List software license seat checkouts',
    description: 'Lists seat checkouts for a software license, filtered by status (open by default, closed, or all).',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams, query: LicenseSeatsQuery },
    responses: {
      200: { description: 'Seat checkouts returned.', schema: LicenseSeatListResponse },
      ...errors,
    },
    extensions: { ...ext('read'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/licenses/{id}/seats/checkout',
    summary: 'Check out a software license seat',
    description:
      'Checks out one seat of the license to a contact, MSP user, or asset holder through the transactional checkout engine. Requires license:update. Returns 409 CONFLICT when no seats are available.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseIdParams, body: { schema: CheckOutLicenseSeatBody } },
    responses: {
      201: { description: 'License seat checked out.', schema: LicenseSeatResponse },
      ...errors,
      ...conflict,
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/licenses/{id}/seats/{checkoutId}/checkin',
    summary: 'Check in a software license seat',
    description:
      'Checks in an open seat checkout belonging to this license through the transactional checkout engine. Requires license:update. Refuses with 409 CONFLICT if the license is not reassignable or the seat is already closed, and 404 NOT_FOUND if checkoutId does not belong to this license.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: LicenseSeatCheckInParams, body: { schema: CheckInLicenseSeatBody, required: false } },
    responses: {
      200: { description: 'License seat checked in.', schema: LicenseSeatResponse },
      ...errors,
      ...conflict,
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });
}
