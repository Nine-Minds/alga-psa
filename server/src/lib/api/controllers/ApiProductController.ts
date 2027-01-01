import { NextRequest, NextResponse } from 'next/server';
import type { Knex } from 'knex';
import { ApiBaseController } from './ApiBaseController';
import { ProductCatalogService } from '../services/ProductCatalogService';
import { ProductDocumentService } from '../services/ProductDocumentService';
import {
  createProductSchema,
  updateProductSchema,
  productListQuerySchema,
  setProductPrimaryImageSchema
} from '../schemas/productSchemas';
import { uuidSchema } from '../schemas/common';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import {
  AuthenticatedApiRequest,
  ForbiddenError,
  ValidationError,
  createSuccessResponse,
  handleApiError
} from '../middleware/apiMiddleware';
import { getConnection } from '../../db/db';

export class ApiProductController extends ApiBaseController {
  private documentService = new ProductDocumentService();

  constructor() {
    const productCatalogService = new ProductCatalogService();

    super(productCatalogService, {
      // Use the existing 'service' RBAC resource (products are a catalog subset).
      resource: 'service',
      selectResponseFields: true,
      createSchema: createProductSchema,
      updateSchema: updateProductSchema,
      querySchema: productListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read'
      }
    });
  }

  /** Both the product (`service`) and the document permission are needed for `action`. */
  private handleDocuments(
    action: 'read' | 'update',
    run: (request: { apiRequest: AuthenticatedApiRequest; productId: string; knex: Knex }) => Promise<NextResponse>
  ) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, action);
          const knex = await getConnection(apiRequest.context.tenant);
          if (!(await hasApiContextPermission(apiRequest.context, 'document', action, knex))) {
            throw new ForbiddenError(`Permission denied: Cannot ${action} document`);
          }
          return run({ apiRequest, productId: await this.extractIdFromPath(apiRequest), knex });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  listDocuments() {
    return this.handleDocuments('read', async ({ apiRequest, productId, knex }) =>
      createSuccessResponse(
        await this.documentService.listDocuments(knex, productId, apiRequest.context), 200, undefined, apiRequest
      ));
  }

  removeDocument() {
    return this.handleDocuments('update', async ({ apiRequest, productId, knex }) => {
      const documentId = uuidSchema.safeParse(new URL(apiRequest.url).pathname.split('/').pop());
      if (!documentId.success) throw new ValidationError('Invalid document ID format');
      await this.documentService.removeDocument(knex, productId, documentId.data, apiRequest.context);
      return new NextResponse(null, { status: 204 });
    });
  }

  setPrimaryImage() {
    return this.handleDocuments('update', async ({ apiRequest, productId, knex }) => {
      const body = setProductPrimaryImageSchema.safeParse(await apiRequest.json().catch(() => null));
      if (!body.success) throw new ValidationError('Validation failed', body.error.issues);
      await this.documentService.setPrimaryImage(knex, productId, body.data.document_id, apiRequest.context);
      return createSuccessResponse({ document_id: body.data.document_id }, 200, undefined, apiRequest);
    });
  }
}
