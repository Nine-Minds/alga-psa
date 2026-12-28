/**
 * API Base Controller
 * Simplified version that properly handles API key authentication
 */

import { NextRequest, NextResponse } from 'next/server';
import { ZodSchema, ZodError } from 'zod';
import { BaseService, CrudOptions } from './types';
import { 
  ApiKeyServiceForApi 
} from '../../services/apiKeyServiceForApi';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import type { IUserWithRoles } from '@alga-psa/types';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { 
  getConnection 
} from '../../db/db';
import { 
  hasPermission 
} from '../../auth/rbac';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { ApiRequest, AuthenticatedApiRequest, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, buildAuthenticatedApiContext, createPaginatedResponse, createSuccessResponse, handleApiError } from '../middleware/apiMiddleware';
import { enforceApiRateLimit } from '../rateLimit/enforce';
import { getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';

class ProductDeniedApiError extends Error {
  statusCode = 403;
  code = 'PRODUCT_ACCESS_DENIED';
  details: Record<string, string>;

  constructor(productCode: string, path: string) {
    super(`Product '${productCode}' does not allow API access to '${path}'`);
    this.name = 'ProductDeniedApiError';
    this.details = { productCode, path };
  }
}

function requestedResponseFields(url: URL): string[] {
  return (url.searchParams.get('fields') ?? '').split(',').map((field) => field.trim()).filter(Boolean);
}

function selectFields(row: Record<string, unknown>, fields: string[]) {
  if (fields.length === 0) return row;
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]));
}

export abstract class ApiBaseController {
  constructor(
    protected service: BaseService,
    protected options: CrudOptions
  ) {}

  /** Runtime permission metadata used by catalog completeness checks. */
  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    const resource = this.options.permissionResource ?? this.options.resource;
    return Object.values(this.options.permissions ?? {}).flatMap((action) =>
      action ? [{ resource, action }] : [],
    );
  }

  /**
   * Authenticate request and set context
   */
  protected async authenticate(req: NextRequest): Promise<AuthenticatedApiRequest> {
    const apiKey = req.headers.get('x-api-key');
    
    if (!apiKey) {
      throw new UnauthorizedError('API key required');
    }

    // Extract tenant ID from header
    let tenantId = req.headers.get('x-tenant-id');
    let keyRecord;

    if (tenantId) {
      // If tenant is provided, validate key for that specific tenant
      keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
    } else {
      // Otherwise, search across all tenants
      keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
      if (keyRecord) {
        tenantId = keyRecord.tenant;
      }
    }
    
    if (!keyRecord) {
      throw new UnauthorizedError('Invalid API key');
    }

    // Get user within tenant context. The internal-user assertion is the
    // context-construction defense: a permissively mocked validator cannot
    // admit a client user into a user-key API context.
    const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

    // Create extended request with context
    const apiRequest = req as AuthenticatedApiRequest;
    apiRequest.context = {
      ...apiAuthContext,
      tenant: keyRecord.tenant,
      user,
      apiKeyId: keyRecord.api_key_id,
    };
    apiRequest.context.rateLimit = await enforceApiRateLimit(apiRequest, apiRequest.context);

    await this.assertProductApiAccess(apiRequest);

    return apiRequest;
  }

  /**
   * Run a handler with the API-key user AND tenant established, so downstream
   * `withAuth`-wrapped server actions resolve the API-key identity instead of
   * treating the request as session-less (which threw a generic 500).
   */
  protected runWithApiKeyContext<T>(apiRequest: AuthenticatedApiRequest, fn: () => Promise<T>): Promise<T> {
    const user = apiRequest.context.user as unknown as IUserWithRoles;
    return runWithApiKeyUser(user, () => runWithApiContext(apiRequest.context, fn));
  }

  /**
   * Check permissions
   */
  protected async checkPermission(
    req: AuthenticatedApiRequest,
    action: string,
    resource?: string,
  ): Promise<void> {
    if (!req.context.user) {
      throw new UnauthorizedError('User context required');
    }

    // Get a connection within the current tenant context
    const knex = await getConnection(req.context.tenant);
    
    const permissionResource = resource ?? this.options.permissionResource ?? this.options.resource;
    const hasAccess = await hasApiContextPermission(req.context, permissionResource, action, knex);
    if (!hasAccess) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} ${resource ?? this.options.resource}`);
    }
  }

  protected async assertProductApiAccess(req: AuthenticatedApiRequest): Promise<void> {
    const productCode = await getTenantProduct(req.context.tenant);
    const pathname = new URL(req.url).pathname;
    const behavior = resolveProductApiBehavior(productCode, pathname);

    if (behavior === 'denied') {
      throw new ProductDeniedApiError(productCode, pathname);
    }
  }

  /**
   * Validate request data
   */
  protected async validateData(req: AuthenticatedApiRequest, schema: ZodSchema): Promise<any> {
    try {
      const body = await req.json().catch(() => ({}));
      return schema.parse(body);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new ValidationError('Validation failed', error.issues);
      }
      throw error;
    }
  }

  /**
   * Validate query parameters
   */
  protected validateQuery(req: AuthenticatedApiRequest, schema: ZodSchema): any {
    try {
      const url = new URL(req.url);
      const query: Record<string, any> = {};
      url.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      return schema.parse(query);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new ValidationError('Query validation failed', error.issues);
      }
      throw error;
    }
  }

  /**
   * Extract ID from request path
   */
  protected async extractIdFromPath(req: AuthenticatedApiRequest): Promise<string> {
    // Check if params were passed from Next.js dynamic route
    if ('params' in req && req.params) {
      const params = await req.params;
      if (params && 'id' in params) {
        const id = params.id;
        
        // Validate UUID format (including nil UUID)
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (id && !uuidRegex.test(id)) {
          throw new ValidationError(`Invalid ${this.options.resource} ID format`);
        }
        
        return id;
      }
    }
    
    // Fallback to extracting from URL path
    const url = new URL(req.url);
    const pathParts = url.pathname.split('/');
    // Handle special cases for plural forms
    let resourcePlural: string;
    let resourceAlternative: string | null = null;
    if (this.options.resource === 'client') {
      resourcePlural = 'clients';
      resourceAlternative = 'clients'; // Support new client terminology
    } else if (this.options.resource === 'time_entry') {
      resourcePlural = 'time-entries';
    } else if (this.options.resource === 'status') {
      resourcePlural = 'statuses';
    } else if (this.options.resource === 'priority') {
      resourcePlural = 'priorities';
    } else {
      resourcePlural = this.options.resource + 's';
    }
    let resourceIndex = pathParts.findIndex(part => part === resourcePlural);
    if (resourceIndex === -1 && resourceAlternative) {
      resourceIndex = pathParts.findIndex(part => part === resourceAlternative);
    }
    const id = pathParts[resourceIndex + 1] || '';
    
    // Validate UUID format (including nil UUID)
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (id && !uuidRegex.test(id)) {
      throw new ValidationError(`Invalid ${this.options.resource} ID format`);
    }
    
    return id;
  }

  /**
   * List resources
   */
  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        // Run within tenant context
        return await this.runWithApiKeyContext(apiRequest, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, this.options.permissions?.list || 'read');

          // Validate query if schema provided
          let validatedQuery: Record<string, unknown> = {};
          if (this.options.querySchema) {
            validatedQuery = this.validateQuery(apiRequest, this.options.querySchema);
          }

          // Parse pagination parameters
          const url = new URL(apiRequest.url);
          const page = parseInt(url.searchParams.get('page') || '1');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '25'), 100);
          // LEVERAGE: friction list-default-sort-created-at — falls back to 'created_at' for every resource, even ones without that column.
          const sort = typeof validatedQuery.sort === 'string'
            ? validatedQuery.sort : url.searchParams.get('sort') || 'created_at';
          const order = (validatedQuery.order || url.searchParams.get('order') || 'desc') as 'asc' | 'desc';
          const fields = requestedResponseFields(url);

          const filters: any = { ...validatedQuery };
          delete filters.page;
          delete filters.limit;
          delete filters.sort;
          delete filters.order;

          const listOptions = { page, limit, filters, sort, order, fields: fields.length > 0 ? fields : undefined };
          const result = await this.service.list(listOptions, apiRequest.context);
          
          return createPaginatedResponse(
            this.options.selectResponseFields ? result.data.map((row) => selectFields(row, fields)) : result.data,
            result.total,
            page,
            limit,
            { sort, order, filters },
            apiRequest,
          );
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Resource not found or permission denied') {
          return handleApiError(new NotFoundError(`${this.options.resource} not found`));
        }
        return handleApiError(error);
      }
    };
  }

  /**
   * Get by ID
   */
  getById() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        // Run within tenant context
        return await this.runWithApiKeyContext(apiRequest, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const resource = await this.service.getById(id, apiRequest.context);
          
          if (!resource) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }
          
          const response = this.options.selectResponseFields
            ? selectFields(resource, requestedResponseFields(new URL(apiRequest.url)))
            : resource;
          return createSuccessResponse(response, 200, undefined, apiRequest);
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Resource not found or permission denied') {
          return handleApiError(new NotFoundError(`${this.options.resource} not found`));
        }
        return handleApiError(error);
      }
    };
  }

  /**
   * Create resource
   */
  create() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        // Run within tenant context
        return await this.runWithApiKeyContext(apiRequest, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, this.options.permissions?.create || 'create');

          // Validate data if schema provided
          let data;
          if (this.options.createSchema) {
            data = await this.validateData(apiRequest, this.options.createSchema);
          } else {
            data = await apiRequest.json();
          }

          try {
            const created = await this.service.create(data, apiRequest.context);
            return createSuccessResponse(created, 201, undefined, apiRequest);
          } catch (error: any) {
            if (error.message && error.message.includes('already exists')) {
              throw new ConflictError(error.message);
            }
            throw error;
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Resource not found or permission denied') {
          return handleApiError(new NotFoundError(`${this.options.resource} not found`));
        }
        return handleApiError(error);
      }
    };
  }

  /**
   * Update resource
   */
  update() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        // Run within tenant context
        return await this.runWithApiKeyContext(apiRequest, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const id = await this.extractIdFromPath(apiRequest);

          // Validate data if schema provided
          let data;
          if (this.options.updateSchema) {
            data = await this.validateData(apiRequest, this.options.updateSchema);
          } else {
            data = await apiRequest.json();
          }

          const updated = await this.service.update(id, data, apiRequest.context);
          
          if (!updated) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }
          
          return createSuccessResponse(updated, 200, undefined, apiRequest);
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Resource not found or permission denied') {
          return handleApiError(new NotFoundError(`${this.options.resource} not found`));
        }
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete resource
   */
  delete() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        // Run within tenant context
        return await this.runWithApiKeyContext(apiRequest, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, this.options.permissions?.delete || 'delete');

          const id = await this.extractIdFromPath(apiRequest);
          if (this.options.checkExistenceBeforeDelete !== false) {
            const resource = await this.service.getById(id, apiRequest.context);
            if (!resource) {
              throw new NotFoundError(`${this.options.resource} not found`);
            }
          }

          await this.service.delete(id, apiRequest.context);
          
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }
}

// Export types for use in derived classes
export type { AuthenticatedApiRequest };
