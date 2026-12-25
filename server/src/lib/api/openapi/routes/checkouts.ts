import { ApiOpenApiRegistry, zOpenApi } from '../registry';

/**
 * Checkout ledger REST API OpenAPI routes
 * (plan 2026-11-09-asset-checkout-parity, F070 / S35).
 */
export function registerCheckoutRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Checkouts';

  const ITEM_KINDS = ['asset', 'license', 'product'] as const;
  const HOLDER_KINDS = ['contact', 'user', 'location', 'asset', 'client'] as const;

  const CheckoutIdParams = registry.registerSchema(
    'CheckoutIdParams',
    zOpenApi.object({
      id: zOpenApi.string().uuid().describe('Checkout UUID from checkouts.checkout_id.'),
    }),
  );

  const CheckoutListQuery = registry.registerSchema(
    'CheckoutListQuery',
    zOpenApi.object({
      page: zOpenApi.string().optional().describe('Page number. Defaults to 1.'),
      limit: zOpenApi.string().optional().describe('Page size, 1 through 100. Defaults to 25.'),
      item_kind: zOpenApi.enum(ITEM_KINDS).optional(),
      holder_kind: zOpenApi.enum(HOLDER_KINDS).optional(),
      client_id: zOpenApi.string().uuid().optional().describe('Owning client of the item (never the borrower).'),
      item_id: zOpenApi.string().uuid().optional(),
      holder_id: zOpenApi.string().uuid().optional(),
      status: zOpenApi
        .enum(['open', 'overdue', 'closed', 'requested'])
        .optional()
        .describe(
          'open = open and not checked in (includes overdue); overdue = open and past its expected check-in under the tenant timezone; closed = checked in; requested = awaiting approval (holds nothing). Rejected requests only appear when status is omitted.',
        ),
      acceptance: zOpenApi.enum(['not_required', 'pending', 'accepted', 'declined']).optional().describe('Holder acceptance state.'),
      from: zOpenApi.string().optional().describe('Lower bound (inclusive) on checked_out_at: YYYY-MM-DD or ISO 8601 timestamp.'),
      to: zOpenApi
        .string()
        .optional()
        .describe('Upper bound on checked_out_at: a YYYY-MM-DD date includes that whole day (UTC); an ISO timestamp is inclusive.'),
    }),
  );

  const CreateCheckoutBody = registry.registerSchema(
    'CreateCheckoutRequest',
    zOpenApi.object({
      item_kind: zOpenApi.enum(ITEM_KINDS),
      item_id: zOpenApi.string().uuid().describe('assets.asset_id, software_licenses.license_id or the product service_id.'),
      holder_kind: zOpenApi.enum(HOLDER_KINDS).describe('Licenses allow contact, user, asset. Components allow asset only.'),
      holder_id: zOpenApi.string().uuid(),
      quantity: zOpenApi.number().int().min(1).optional().describe('Products only (defaults to 1); assets and licenses are always 1.'),
      stock_location_id: zOpenApi.string().uuid().optional().describe('Required for products: the source stock location.'),
      expected_checkin_at: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('YYYY-MM-DD date (stored as UTC midnight, due for that whole tenant-local day) or ISO 8601 timestamp.'),
      note: zOpenApi.string().max(4000).nullable().optional(),
    }),
  );

  const CheckInBody = registry.registerSchema(
    'CheckInCheckoutRequest',
    zOpenApi.object({
      note: zOpenApi.string().max(4000).nullable().optional(),
      stock_location_id: zOpenApi.string().uuid().optional().describe('Return location for accessory and component product check-ins.'),
      quantity: zOpenApi.number().int().min(1).optional().describe('Products only: units to return; fewer than checked out splits the row.'),
    }),
  );

  const UpdateCheckoutBody = registry.registerSchema(
    'UpdateCheckoutRequest',
    zOpenApi.object({
      expected_checkin_at: zOpenApi
        .string()
        .nullable()
        .optional()
        .describe('YYYY-MM-DD date or ISO 8601 timestamp; null clears it. Changing it re-arms the asset.checkin_due trigger.'),
      note: zOpenApi.string().max(4000).nullable().optional().describe('Replaces checkout_note; a blank value clears it.'),
    }),
  );

  const CheckoutView = registry.registerSchema(
    'Checkout',
    zOpenApi.object({
      tenant: zOpenApi.string().uuid(),
      checkout_id: zOpenApi.string().uuid(),
      item_kind: zOpenApi.enum(ITEM_KINDS),
      item_id: zOpenApi.string().uuid(),
      quantity: zOpenApi.number().int(),
      holder_kind: zOpenApi.enum(HOLDER_KINDS),
      holder_id: zOpenApi.string().uuid(),
      client_id: zOpenApi.string().uuid().describe('Owning client of the item (never the borrower).'),
      checked_out_at: zOpenApi.string(),
      checked_out_by: zOpenApi.string().uuid().nullable(),
      expected_checkin_at: zOpenApi.string().nullable(),
      checked_in_at: zOpenApi.string().nullable(),
      checked_in_by: zOpenApi.string().uuid().nullable(),
      checkout_note: zOpenApi.string().nullable(),
      checkin_note: zOpenApi.string().nullable(),
      source: zOpenApi.string(),
      state: zOpenApi.enum(['requested', 'open', 'closed', 'rejected']),
      requested_by: zOpenApi.string().uuid().nullable(),
      approved_by: zOpenApi.string().uuid().nullable(),
      approved_at: zOpenApi.string().nullable(),
      rejection_note: zOpenApi.string().nullable(),
      checkin_requested_by: zOpenApi.string().uuid().nullable(),
      checkin_requested_at: zOpenApi.string().nullable(),
      acceptance_state: zOpenApi.enum(['not_required', 'pending', 'accepted', 'declined']),
      acceptance_request_id: zOpenApi.string().uuid().nullable(),
      origin_stock_location_id: zOpenApi.string().uuid().nullable(),
      holder_name: zOpenApi.string().nullable().optional().describe('List only: display name of the holder (null when unreadable).'),
      is_overdue: zOpenApi.boolean().describe('Derived: open, not checked in, and past the expected check-in in the tenant timezone.'),
    }),
  );

  const CheckoutResponse = registry.registerSchema(
    'CheckoutResponse',
    zOpenApi.object({ success: zOpenApi.boolean(), data: CheckoutView }),
  );

  const CheckInResponse = registry.registerSchema(
    'CheckInCheckoutResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: CheckoutView.extend({
        remaining_checkout: CheckoutView.nullable().describe('The still-open row after a partial product return; null otherwise.'),
      }),
    }),
  );

  const CheckoutListResponse = registry.registerSchema(
    'CheckoutListResponse',
    zOpenApi.object({
      success: zOpenApi.boolean(),
      data: zOpenApi.array(CheckoutView),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
      }),
    }),
  );

  const ErrorEnvelope = registry.registerSchema(
    'CheckoutErrorResponse',
    zOpenApi.object({
      success: zOpenApi.boolean().optional(),
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional().describe('Includes `reason`, the engine error code (for example checkout_not_open, already_checked_out, insufficient_stock, self_custody_forbidden).'),
      }),
    }),
  );

  const errors = {
    400: { description: 'Body, query or reference failed validation (including invalid holder kind or date).', schema: ErrorEnvelope },
    401: { description: 'x-api-key is missing or invalid.', schema: ErrorEnvelope },
    403: { description: 'Caller lacks the required permission, or strict custody forbids closing a checkout they hold.', schema: ErrorEnvelope },
    404: { description: 'Checkout, item, holder or stock location not found, or not visible to the caller.', schema: ErrorEnvelope },
    500: { description: 'Unexpected error.', schema: ErrorEnvelope },
  };

  const conflict = (description: string) => ({ 409: { description, schema: ErrorEnvelope } });

  const ext = (action: 'read' | 'update') => ({
    'x-tenant-scoped': true,
    'x-request-context-required': true,
    'x-rbac-resource': 'asset',
    'x-rbac-action': action,
    'x-rbac-note':
      'RBAC depends on the item kind: asset (asset:update + record-level update; asset:read + record-level read for list rows), license (license:update / license:read), product (inventory:update / inventory:read + client scope).',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/checkouts',
    summary: 'List the checkout ledger',
    description:
      'Returns paginated ledger rows, newest first, each with a derived is_overdue. Rows are authorized one by one: asset rows pass the record-level asset read decision, license rows need license:read, product rows need inventory:read and client scope. Rows the caller cannot read are omitted and not counted.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { query: CheckoutListQuery },
    responses: {
      200: { description: 'Paginated checkout ledger rows.', schema: CheckoutListResponse },
      ...errors,
    },
    extensions: ext('read'),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/checkouts',
    summary: 'Check out an item',
    description:
      'Checks out an asset, license seat or product to a holder through the checkout engine with source api. A user checking an MSP-owned item out to themselves under strict custody is recorded as state requested (holds nothing until approved); this is returned as a normal 201, not an error. Requires asset:update + record-level update (assets), license:update (licenses) or inventory:update (products).',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { body: { schema: CreateCheckoutBody } },
    responses: {
      201: { description: 'Checkout created (state open, or requested).', schema: CheckoutResponse },
      ...errors,
      ...conflict('Item already checked out, no seats available, or insufficient stock.'),
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/checkouts/{id}/checkin',
    summary: 'Check in a checkout',
    description:
      'Closes an open checkout. The request body is optional (it may carry a check-in note). A requested, rejected or already closed checkout is not open and answers 409 (reason checkout_not_open). The actor cannot check in a checkout they hold under strict custody (403, reason self_custody_forbidden).',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: CheckoutIdParams, body: { schema: CheckInBody, required: false } },
    responses: {
      200: { description: 'Checkout closed.', schema: CheckInResponse },
      ...errors,
      ...conflict('Checkout is not open.'),
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'patch',
    path: '/api/v1/checkouts/{id}',
    summary: 'Edit a checkout',
    description:
      'Edits the expected check-in date and/or the note of an open checkout; at least one is required (400 otherwise). Changing the date re-arms the asset.checkin_due trigger because its dedupe keys include the date.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: CheckoutIdParams, body: { schema: UpdateCheckoutBody } },
    responses: {
      200: { description: 'Checkout updated.', schema: CheckoutResponse },
      ...errors,
      ...conflict('Checkout is not open.'),
    },
    extensions: { ...ext('update'), 'x-not-paginated': true },
    edition: 'both',
  });
}
