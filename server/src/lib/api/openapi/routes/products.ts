import type { ZodTypeAny } from 'zod';
import {
  createProductSchema,
  productListQuerySchema,
  setProductPrimaryImageSchema,
  updateProductSchema,
} from '../../schemas/productSchemas';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';

export function registerProductRoutes(
  registry: ApiOpenApiRegistry,
  deps: { ErrorResponse: ZodTypeAny },
) {
  const tags = ['Products', 'Service Catalog'];

  const ProductIdParams = registry.registerSchema(
    'ProductIdParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Product UUID.'),
    }),
  );

  const ProductPrice = registry.registerSchema(
    'ProductPrice',
    zOpenApi.object({
      currency_code: zOpenApi.string().length(3),
      rate: zOpenApi.number().describe('Rate in integer minor units (e.g. cents).'),
      display_order: zOpenApi.number().int().optional()
        .describe('Position within its window; 0 is the primary price. Responses are sorted by display_order, then currency_code.'),
      effective_date: zOpenApi.string().nullable().optional()
        .describe('Calendar date the price takes effect; the epoch when untagged.'),
    }),
  );

  const ProductResource = registry.registerSchema(
    'ProductCatalogEntry',
    zOpenApi.object({
      service_id: zOpenApi.string().guid(),
      tenant: zOpenApi.string().guid(),
      service_name: zOpenApi.string(),
      custom_service_type_id: zOpenApi.string().guid(),
      billing_method: zOpenApi.enum(['usage']),
      default_rate: zOpenApi.number().nullable()
        .describe('Primary price in integer minor units. Null when the product has no catalog price yet (created by an ordered-quote import).'),
      unit_of_measure: zOpenApi.string(),
      unit_code: zOpenApi.string().nullable().optional(),
      category_id: zOpenApi.string().guid().nullable().optional(),
      tax_rate_id: zOpenApi.string().guid().nullable().optional(),
      description: zOpenApi.string().nullable().optional(),
      item_kind: zOpenApi.enum(['product']),
      is_active: zOpenApi.boolean().optional(),
      sku: zOpenApi.string().nullable().optional(),
      barcode: zOpenApi.string().nullable().optional(),
      cost: zOpenApi.number().nullable().optional(),
      cost_currency: zOpenApi.string().length(3).nullable().optional(),
      vendor: zOpenApi.string().nullable().optional(),
      manufacturer: zOpenApi.string().nullable().optional(),
      product_category: zOpenApi.string().nullable().optional(),
      is_license: zOpenApi.boolean().optional(),
      license_term: zOpenApi.string().nullable().optional(),
      license_billing_cadence: zOpenApi.string().nullable().optional(),
      service_type_name: zOpenApi.string().optional(),
      prices: zOpenApi.array(ProductPrice).optional()
        .describe('Current price per currency (latest effective on or before today).'),
      scheduled_prices: zOpenApi.array(ProductPrice).optional()
        .describe('Future-dated prices that are not yet billed.'),
    }).describe('Product catalog entry.'),
  );

  const ProductEnvelope = registry.registerSchema(
    'ProductEnvelope',
    zOpenApi.object({
      data: ProductResource,
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const PaginatedProductEnvelope = registry.registerSchema(
    'PaginatedProductEnvelope',
    zOpenApi.object({
      data: zOpenApi.array(ProductResource),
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

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/products',
    summary: 'List products',
    description:
      'Returns product catalog entries where item_kind is product. Use this endpoint to inspect existing product catalog records and to gather prerequisite IDs such as custom_service_type_id and category_id before creating a new product.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      query: productListQuerySchema,
    },
    responses: {
      200: {
        description: 'Products returned successfully.',
        schema: PaginatedProductEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'service',
      'x-chat-callable': true,
      'x-chat-display-name': 'List Products',
      'x-chat-rbac-resource': 'service',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/products',
    summary: 'Create product',
    description:
      'Creates a new product catalog entry. Resolve custom_service_type_id with GET /api/v1/service-types and category_id with GET /api/v1/categories/service before calling this endpoint. Products are catalog entries with item_kind product and always use billing_method usage. Supply prices (integer minor units) to set the displayed prices; prices[0] is primary and is mirrored into default_rate. Shorthand: currency_code + default_rate (integer minor units) creates a single price { currency_code, rate: default_rate }; default_rate is required with currency_code and currency_code cannot be combined with prices.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      body: {
        schema: createProductSchema,
        description: 'Product creation payload.',
      },
    },
    responses: {
      201: {
        description: 'Product created successfully.',
        schema: ProductEnvelope,
      },
      400: {
        description: 'Validation error, including rejected price writes: unsupported currency, fractional or negative rate, duplicate currency, scheduled date not in the future, default_rate conflicting with prices[0].rate, an unsupported currency_code, currency_code without default_rate, or currency_code combined with prices.',
        schema: deps.ErrorResponse,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      409: {
        description: 'A product with the submitted SKU or barcode already exists.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'service',
      'x-chat-callable': true,
      'x-chat-display-name': 'Create Product',
      'x-chat-rbac-resource': 'service',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/products/{id}',
    summary: 'Get product',
    description: 'Returns a single product catalog entry by UUID.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProductIdParams,
    },
    responses: {
      200: {
        description: 'Product returned successfully.',
        schema: ProductEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Product not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'service',
      'x-chat-callable': true,
      'x-chat-display-name': 'Get Product',
      'x-chat-rbac-resource': 'service',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/products/{id}',
    summary: 'Update product',
    description: 'Updates a product catalog entry by UUID. Send prices to replace the current price window (prices[0] is primary and is mirrored into default_rate) and scheduled_prices to replace the future window; either is applied in full or rejected with 400. Sending only default_rate rewrites the rate of the primary current price. Shorthand: currency_code + default_rate (integer minor units) upserts that single currency as the primary price (prices[0], mirrored into default_rate), replacing its rate or adding it, and leaves the other current prices of the product untouched; default_rate is required with currency_code and currency_code cannot be combined with prices. A default_rate that differs from prices[0].rate, currency_code without default_rate, currency_code together with prices, an unsupported currency, a fractional or negative rate, or a duplicate currency returns 400.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProductIdParams,
      body: {
        schema: updateProductSchema,
        description: 'Product update payload.',
      },
    },
    responses: {
      200: {
        description: 'Product updated successfully.',
        schema: ProductEnvelope,
      },
      400: {
        description: 'Validation error, including rejected price writes: unsupported currency, fractional or negative rate, duplicate currency, scheduled date not in the future, default_rate conflicting with prices[0].rate, an unsupported currency_code, currency_code without default_rate, or currency_code combined with prices.',
        schema: deps.ErrorResponse,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Product not found.',
        schema: deps.ErrorResponse,
      },
      409: {
        description: 'A product with the submitted SKU or barcode already exists.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'service',
      'x-chat-callable': true,
      'x-chat-display-name': 'Update Product',
      'x-chat-rbac-resource': 'service',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/products/{id}',
    summary: 'Delete product',
    description: 'Deletes a product catalog entry by UUID and removes its external mappings. Returns a conflict with dependency blockers when the entry is in use.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProductIdParams,
    },
    responses: {
      204: {
        description: 'Product deleted successfully.',
        emptyBody: true,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Product not found.',
        schema: deps.ErrorResponse,
      },
      409: {
        description: 'Deletion is blocked by dependencies listed in error.details.dependencies.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'service',
      'x-chat-callable': true,
      'x-chat-display-name': 'Delete Product',
      'x-chat-rbac-resource': 'service',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });
  const ProductDocument = registry.registerSchema(
    'ProductDocument',
    zOpenApi.object({
      document_id: zOpenApi.string().guid(),
      document_name: zOpenApi.string(),
      mime_type: zOpenApi.string().nullable().optional(),
      file_size: zOpenApi.number().nullable().optional(),
      type_name: zOpenApi.string().nullable().optional(),
      folder_path: zOpenApi.string().nullable().optional(),
      created_by: zOpenApi.string().guid().nullable().optional(),
      created_by_full_name: zOpenApi.string().nullable().optional(),
      entered_at: zOpenApi.string().nullable().optional(),
      updated_at: zOpenApi.string().nullable().optional(),
      is_product_image: zOpenApi.boolean()
        .describe('True for the image that shows the product: the one set with PUT primary-image, otherwise the oldest attached image. An image counts once its thumbnail has been generated.'),
    }).describe('A file attached to a product. Product files are internal; client portal users never see them.'),
  );
  const ProductDocumentsEnvelope = registry.registerSchema(
    'ProductDocumentsEnvelope',
    zOpenApi.object({
      data: zOpenApi.array(ProductDocument),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );
  const ProductPrimaryImageEnvelope = registry.registerSchema(
    'ProductPrimaryImageEnvelope',
    zOpenApi.object({
      data: zOpenApi.object({ document_id: zOpenApi.string().guid() }),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );
  const ProductDocumentParams = registry.registerSchema(
    'ProductDocumentParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Product UUID.'),
      documentId: zOpenApi.string().guid().describe('Document UUID.'),
    }),
  );

  const documentErrors = {
    400: { description: 'Invalid ID or body.', schema: deps.ErrorResponse },
    401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
    403: { description: 'The service or the document permission is missing.', schema: deps.ErrorResponse },
    404: { description: 'Product not found, or the document is not attached to it or not accessible.', schema: deps.ErrorResponse },
  };
  const documentExtensions = (displayName: string, approval: boolean) => ({
    'x-tenant-header-required': true,
    'x-rbac-resource': 'service',
    'x-chat-callable': true,
    'x-chat-display-name': displayName,
    'x-chat-rbac-resource': 'service',
    'x-chat-approval-required': approval,
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/products/{id}/documents',
    summary: 'List product documents',
    description: 'Lists the files attached to a product, newest first, and marks the image that shows the product. Requires service:read and document:read. Files the caller may not read are left out. Attach a file with POST /api/v1/documents and entity_type product.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProductIdParams },
    responses: { 200: { description: 'Documents returned successfully.', schema: ProductDocumentsEnvelope }, ...documentErrors },
    extensions: documentExtensions('List Product Documents', false),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/products/{id}/documents/{documentId}',
    summary: 'Detach product document',
    description: 'Removes the link between a file and a product. The document stays in the document library. Requires service:update and document:update.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProductDocumentParams },
    responses: { 204: { description: 'Document detached.', emptyBody: true }, ...documentErrors },
    extensions: documentExtensions('Detach Product Document', true),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/products/{id}/primary-image',
    summary: 'Set product image',
    description: 'Chooses which attached image shows the product, replacing the previous choice. The document must already be attached to the product and be an image the server can read (HEIC is refused). Requires service:update and document:update.',
    tags,
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProductIdParams,
      body: { schema: setProductPrimaryImageSchema, description: 'The attached image to use.' },
    },
    responses: { 200: { description: 'Product image set.', schema: ProductPrimaryImageEnvelope }, ...documentErrors },
    extensions: documentExtensions('Set Product Image', true),
    edition: 'both',
  });
}
