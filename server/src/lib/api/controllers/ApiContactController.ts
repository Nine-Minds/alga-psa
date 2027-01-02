/**
 * API Contact Controller V2
 * Simplified version with proper API key authentication
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController } from './ApiBaseController';
import { ContactService } from '../services/ContactService';
import { 
  createContactSchema,
  updateContactSchema,
  contactListQuerySchema,
  contactSearchSchema,
  contactExportQuerySchema
} from '../schemas/contact';
import { 
  ApiKeyServiceForApi 
} from '../../services/apiKeyServiceForApi';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { 
  hasPermission 
} from '../../auth/rbac';
import { ApiRequest, ForbiddenError, UnauthorizedError, ValidationError, buildAuthenticatedApiContext, createSuccessResponse, handleApiError } from '../middleware/apiMiddleware';
import { ZodError } from 'zod';

export class ApiContactController extends ApiBaseController {
  private contactService: ContactService;

  constructor() {
    const contactService = new ContactService();
    
    super(contactService, {
      resource: 'contact',
      checkExistenceBeforeDelete: false,
      createSchema: createContactSchema,
      updateSchema: updateContactSchema,
      querySchema: contactListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read'
      }
    });
    
    this.contactService = contactService;
  }

  /**
   * Upload contact avatar (multipart field `avatar`)
   */
  uploadAvatar() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context!, async () => {
          await this.checkPermission(apiRequest, 'update');
          const contactId = await this.extractIdFromPath(apiRequest);
          const formData = await req.formData();
          const file = formData.get('avatar');
          if (!(file instanceof File)) {
            throw new ValidationError('Avatar file is required');
          }
          const result = await this.contactService.uploadAvatar(contactId, file, apiRequest.context!);
          return createSuccessResponse(result);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete contact avatar
   */
  deleteAvatar() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context!, async () => {
          await this.checkPermission(apiRequest, 'update');
          const contactId = await this.extractIdFromPath(apiRequest);
          const result = await this.contactService.deleteAvatar(contactId, apiRequest.context!);
          return createSuccessResponse(result);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Search contacts
   */
  search() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiKey = req.headers.get('x-api-key');
        
        if (!apiKey) {
          throw new UnauthorizedError('API key required');
        }

        // Extract tenant ID
        let tenantId = req.headers.get('x-tenant-id');
        let keyRecord;

        if (tenantId) {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
        } else {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
          if (keyRecord) {
            tenantId = keyRecord.tenant;
          }
        }
        
        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }

        // Get user
        const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

        // Create request with context
        const apiRequest = req as ApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user
        };

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'contact', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read contact');
          }

          // Validate query
          let validatedQuery;
          try {
            const url = new URL(req.url);
            const query: Record<string, any> = {};
            url.searchParams.forEach((value, key) => {
              query[key] = value;
            });
            validatedQuery = contactSearchSchema.parse(query);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Query validation failed', error.issues);
            }
            throw error;
          }

          const result = await this.contactService.search(
            validatedQuery,
            apiRequest.context!
          );

          return createSuccessResponse(result);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Export contacts
   */
  export() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiKey = req.headers.get('x-api-key');
        
        if (!apiKey) {
          throw new UnauthorizedError('API key required');
        }

        // Extract tenant ID
        let tenantId = req.headers.get('x-tenant-id');
        let keyRecord;

        if (tenantId) {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
        } else {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
          if (keyRecord) {
            tenantId = keyRecord.tenant;
          }
        }
        
        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }

        // Get user
        const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

        // Create request with context
        const apiRequest = req as ApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user
        };

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'contact', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read contact');
          }

          // Validate query
          let validatedQuery;
          try {
            const url = new URL(req.url);
            const query: Record<string, any> = {};
            url.searchParams.forEach((value, key) => {
              query[key] = value;
            });
            validatedQuery = contactExportQuerySchema.parse(query);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Query validation failed', error.issues);
            }
            throw error;
          }

          const { format = 'csv', ...filters } = validatedQuery;
          
          const data = await this.contactService.exportContacts(
            filters,
            format,
            apiRequest.context!
          );

          if (format === 'csv') {
            return new NextResponse(data as string, {
              headers: {
                'Content-Type': 'text/csv',
                'Content-Disposition': 'attachment; filename="contacts.csv"'
              }
            });
          }

          // For JSON format, parse the string data back to array
          if (format === 'json') {
            return createSuccessResponse(JSON.parse(data as string));
          }
          
          return createSuccessResponse(data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get contact statistics
   */
  stats() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiKey = req.headers.get('x-api-key');
        
        if (!apiKey) {
          throw new UnauthorizedError('API key required');
        }

        // Extract tenant ID
        let tenantId = req.headers.get('x-tenant-id');
        let keyRecord;

        if (tenantId) {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
        } else {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
          if (keyRecord) {
            tenantId = keyRecord.tenant;
          }
        }
        
        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }

        // Get user
        const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

        // Create request with context
        const apiRequest = req as ApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user
        };

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'contact', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read contact');
          }

          const stats = await this.contactService.getContactStats(apiRequest.context!);
          
          return createSuccessResponse(stats);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }
}
