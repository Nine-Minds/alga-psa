/**
 * API Webhook Controller V2
 * Simplified version with proper API key authentication for webhook management
 */

import { hasApiContextPermission } from '../middleware/apiContextPermission';
import crypto from 'node:crypto';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { WebhookService } from '../services/WebhookService';
import { 
  createWebhookSchema,
  updateWebhookSchema,
  webhookListQuerySchema,
  webhookTestSchema,
  webhookFilterSchema,
  bulkWebhookOperationSchema,
  webhookSearchSchema,
  webhookAnalyticsSchema,
  webhookOwnerScopeSchema,
  webhookSubscriptionSchema,
  webhookTemplateSchema,
  webhookEventSchema,
  webhookRetryFailedSchema,
  webhookSignatureSchema,
  CreateWebhookData,
  UpdateWebhookData,
  WebhookTest,
  WebhookFilterData,
  WebhookAnalytics
} from '../schemas/webhookSchemas';
import { z } from 'zod';
import { 
  ApiKeyServiceForApi 
} from '../../services/apiKeyServiceForApi';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { 
  runWithTenant 
} from '../../db';
import { 
  getConnection 
} from '../../db/db';
import { ApiRequest, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, buildAuthenticatedApiContext, createPaginatedResponse, createSuccessResponse, handleApiError } from '../middleware/apiMiddleware';
import { ZodError } from 'zod';
import { webhookModel } from '../../webhooks/webhookModel';
import { WEBHOOK_EVENT_NAMES } from '../../webhooks/eventRegistry';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { verifyWebhookSignature as verifyAlgaWebhookSignature } from '../../webhooks/sign';
import { signRequest } from '../../webhooks/sign';
import {
  buildSignedWebhookRequestHeaders,
  buildWebhookEnvelope,
} from '../../webhooks/processWebhookDeliveryJob';
import { performWebhookDeliveryRequest } from '../../webhooks/delivery';
import { assertWebhookOperationAllowed } from '../../webhooks/ownerGuard';
import { getTenantProduct, ProductAccessError } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { partialWithoutDefaults } from '@alga-psa/validation/lib/partialWithoutDefaults';

const WEBHOOK_PERMISSION_ACTIONS = [
  'read', 'create', 'update', 'delete', 'test', 'retry', 'system_settings',
  'analytics', 'bulk_update', 'manage_subscriptions', 'verify',
  'manage_security', 'export', 'trigger',
] as const;

export class ApiWebhookController {
  private webhookService: WebhookService;

  constructor() {
    // Persistence is webhookModel; the event bus and audit log are optional and not wired for the REST API.
    this.webhookService = new WebhookService();
  }

  /** Runtime permission contract for this controller's custom authorization path. */
  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    return WEBHOOK_PERMISSION_ACTIONS.map((action) => ({ resource: 'webhook', action }));
  }

  /**
   * Authenticate request and set context
   */
  private async authenticate(req: NextRequest): Promise<ApiRequest> {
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

    // Get user within tenant context
    const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

    // Create extended request with context
    const apiRequest = req as ApiRequest;
    apiRequest.context = {
      userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
      tenant: keyRecord.tenant,
      user
    };

    const productCode = await getTenantProduct(apiRequest.context.tenant);
    const pathname = new URL(req.url).pathname;
    if (resolveProductApiBehavior(productCode, pathname) === 'denied') {
      throw new ProductAccessError(`api:${pathname}`, productCode);
    }

    return apiRequest;
  }

  /**
   * Check permissions
   */
  // LEVERAGE: friction webhook-controller-off-base — this class re-implements ApiBaseController's authenticate and
  // checkPermission instead of extending it: it has no BaseService/CrudOptions, its authenticate builds a narrower
  // context (no rate limit, ProductAccessError rather than the base product gate) and every handler is typed on
  // ApiRequest. Folding it in changes auth behaviour, so the base needs a service-less/option-less mode first.
  private async checkPermission(req: ApiRequest, action: string): Promise<void> {
    if (!(WEBHOOK_PERMISSION_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`Undeclared webhook permission action: ${action}`);
    }
    if (!req.context?.user) {
      throw new UnauthorizedError('User context required');
    }

    // Get a connection within the current tenant context
    const knex = await getConnection(req.context.tenant);
    
    const hasAccess = await hasApiContextPermission(req.context, 'webhook', action, knex);
    if (!hasAccess) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} webhook`);
    }
  }

  /**
   * Extract ID from request path
   */
  private async extractIdFromPath(req: ApiRequest): Promise<string> {
    // Check if params were passed from Next.js dynamic route
    if ('params' in req && req.params) {
      const params = await req.params;
      if (params && 'id' in params) {
        const id = params.id;
        
        // Validate UUID format (including nil UUID)
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (id && !uuidRegex.test(id)) {
          throw new ValidationError(`Invalid webhook ID format`);
        }
        
        return id;
      }
    }
    
    // Fallback to extracting from URL path
    const url = new URL(req.url);
    const pathParts = url.pathname.split('/');
    const resourceIndex = pathParts.findIndex(part => part === 'webhooks');
    const id = pathParts[resourceIndex + 1] || '';
    
    // Validate UUID format (including nil UUID)
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (id && !uuidRegex.test(id)) {
      throw new ValidationError(`Invalid webhook ID format`);
    }
    
    return id;
  }

  /**
   * Extract the template id from /webhooks/templates/{id}. extractIdFromPath reads the segment after
   * 'webhooks', which on these routes is the literal 'templates'.
   */
  private extractTemplateIdFromPath(req: ApiRequest): string {
    const pathParts = new URL(req.url).pathname.split('/');
    const templateId = pathParts[pathParts.findIndex(part => part === 'templates') + 1] || '';
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(templateId)) {
      throw new ValidationError('Invalid webhook template ID format');
    }
    return templateId;
  }

  // ============================================================================
  // WEBHOOK CRUD OPERATIONS
  // ============================================================================

  /**
   * List webhooks with filtering and pagination
   */
  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          // Parse query parameters
          const url = new URL(apiRequest.url);
          const page = parseInt(url.searchParams.get('page') || '1');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '25'), 100);
          const sort = url.searchParams.get('sort') || 'created_at';
          const order = (url.searchParams.get('order') || 'desc') as 'asc' | 'desc';

          // Extract filters
          const query: Record<string, any> = {};
          url.searchParams.forEach((value, key) => {
            if (!['page', 'limit', 'sort', 'order'].includes(key)) {
              query[key] = value;
            }
          });

          const result = await this.webhookService.listWebhooks(query, apiRequest.context!.tenant, page, limit);
          
          return createPaginatedResponse(
            result.data,
            result.pagination.total,
            page,
            limit,
            { sort, order, filters: query }
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get webhook details
   */
  getById() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const webhook = await this.webhookService.getWebhook(id, apiRequest.context!.tenant);
          
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }

          return createSuccessResponse(webhook.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create new webhook
   */
  create() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'create');

          // Validate data
          const data = await this.validateData(apiRequest, createWebhookSchema);

          try {
            const webhook = await this.webhookService.createWebhook(
              data,
              apiRequest.context!.tenant,
              apiRequest.context!.userId
            );
            
            return createSuccessResponse(webhook.data, 201);
          } catch (error: any) {
            if (error.message && error.message.includes('already exists')) {
              throw new ConflictError(error.message);
            }
            throw error;
          }
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update webhook
   */
  update() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const data = await this.validateData(apiRequest, updateWebhookSchema);

          const webhook = await this.webhookService.updateWebhook(
            id,
            data,
            apiRequest.context!.tenant,
            apiRequest.context!.userId
          );
          
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }
          
          return createSuccessResponse(webhook.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete webhook
   */
  delete() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'delete');

          const id = await this.extractIdFromPath(apiRequest);
          
          // Check if webhook exists
          const webhook = await this.webhookService.getWebhook(id, apiRequest.context!.tenant);
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }
          
          await this.webhookService.deleteWebhook(id, apiRequest.context!.tenant, apiRequest.context!.userId);
          
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // WEBHOOK TESTING AND VALIDATION
  // ============================================================================

  /**
   * Test webhook configuration
   */
  test() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          // Validate data
          const testData = await this.validateData(apiRequest, webhookTestSchema);
          
          const result = await this.webhookService.testWebhook(testData, apiRequest.context!.tenant);
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Test specific webhook
   */
  testById() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          const id = await this.extractIdFromPath(apiRequest);
          await this.validateData(apiRequest, webhookTestSchema.partial());

          const webhook = await webhookModel.getById(id, apiRequest.context!.tenant);
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }
          assertWebhookOperationAllowed(webhook, 'test');

          const signingSecret = await webhookModel.getSigningSecret(id, apiRequest.context!.tenant);
          if (!signingSecret) {
            throw new NotFoundError('Webhook signing secret not found');
          }

          const eventId = crypto.randomUUID();
          const deliveryId = crypto.randomUUID();
          const testedAt = new Date();
          const request = {
            webhookId: id,
            eventId,
            eventType: 'webhook.test',
            occurredAt: testedAt.toISOString(),
            payload: {
              webhook_id: id,
              webhook_name: webhook.name,
              is_test: true,
            },
            attempt: 1,
          };
          const envelope = buildWebhookEnvelope(apiRequest.context!.tenant, request);
          const requestBody = JSON.stringify(envelope);
          const signature = signRequest(
            signingSecret,
            requestBody,
            Math.floor(testedAt.getTime() / 1000),
          );
          const requestHeaders = buildSignedWebhookRequestHeaders({
            deliveryId,
            request,
            signature,
            customHeaders: webhook.customHeaders,
          });
          const deliveryResult = await performWebhookDeliveryRequest({
            webhook_id: id,
            url: webhook.url,
            method: webhook.method,
            headers: requestHeaders,
            payload: envelope,
            verify_ssl: webhook.verifySsl,
          });

          const delivery = await webhookModel.recordDelivery({
            tenant: apiRequest.context!.tenant,
            deliveryId,
            webhookId: id,
            eventId,
            eventType: 'webhook.test',
            requestHeaders,
            requestBody: envelope,
            responseStatusCode: deliveryResult.status_code ?? null,
            responseHeaders: deliveryResult.response_headers ?? null,
            responseBody: deliveryResult.response_body ?? null,
            status: deliveryResult.success ? 'delivered' : 'abandoned',
            attemptNumber: 1,
            durationMs: deliveryResult.duration_ms ?? null,
            errorMessage: deliveryResult.error_message ?? null,
            nextRetryAt: null,
            isTest: true,
            attemptedAt: testedAt,
            completedAt: testedAt,
          });
          
          return createSuccessResponse({
            test_id: eventId,
            delivery_id: delivery.deliveryId,
            success: deliveryResult.success,
            status_code: deliveryResult.status_code,
            response_time_ms: deliveryResult.duration_ms,
            response_body: deliveryResult.response_body,
            error_message: deliveryResult.error_message,
            tested_at: testedAt.toISOString(),
          });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Validate specific webhook configuration
   */
  validate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const webhook = await this.webhookService.getWebhook(id, apiRequest.context!.tenant);
          
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }

          // Validate webhook configuration
          // TODO: Implement validateWebhookConfiguration method in WebhookService
          const validationResult = { valid: true, errors: [] }; // Temporary stub
          
          return createSuccessResponse(validationResult);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Validate webhook configuration (generic - from payload)
   */
  validateGeneric() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const webhookConfig = await this.validateData(apiRequest, partialWithoutDefaults(createWebhookSchema));

          // Validate webhook configuration from payload
          // TODO: Implement validateWebhookConfiguration method in WebhookService
          const validationResult = { valid: true, errors: [], configuration: webhookConfig }; // Temporary stub
          
          return createSuccessResponse(validationResult);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // DELIVERY HISTORY AND RETRY FUNCTIONALITY
  // ============================================================================

  /**
   * Get webhook delivery history
   */
  getDeliveries() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const query = this.validateQuery(apiRequest, z.object({
            page: z.coerce.number().min(1).default(1),
            limit: z.coerce.number().min(1).max(100).default(25),
            status: z.enum(['pending', 'delivered', 'failed', 'retrying', 'abandoned', 'wait_expired']).optional(),
            from_date: z.string().datetime().optional(),
            to_date: z.string().datetime().optional()
          }));
          
          const options = {
            page: query.page || 1,
            limit: query.limit || 25,
            status: query.status,
            from_date: query.from_date,
            to_date: query.to_date
          };
          
          const deliveries = await this.webhookService.getDeliveryHistory(
            id,
            apiRequest.context!.tenant,
            options.page,
            options.limit
          );
          
          return createPaginatedResponse(
            deliveries.data,
            deliveries.pagination.total,
            deliveries.pagination.page,
            deliveries.pagination.limit
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Retry failed delivery
   */
  retryDelivery() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);

        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'retry');

          const url = new URL(apiRequest.url);
          const pathParts = url.pathname.split('/');
          const deliveryId = pathParts[pathParts.length - 2]; // delivery_id is before 'retry'
          const webhookId = await this.extractIdFromPath(apiRequest);

          const result = await this.webhookService.retryDelivery(
            webhookId,
            deliveryId,
            apiRequest.context!.tenant
          );

          return createSuccessResponse(result.data, 202);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Retry every failed/abandoned delivery of a webhook
   */
  retryFailed() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);

        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'retry');

          const id = await this.extractIdFromPath(apiRequest);
          const options = await this.validateData(apiRequest, webhookRetryFailedSchema);

          const result = await this.webhookService.retryFailedDeliveries(
            id,
            apiRequest.context!.tenant,
            { since: options.since, limit: options.limit }
          );

          return createSuccessResponse(result.data, 202);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get delivery details
   */
  getDelivery() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const url = new URL(apiRequest.url);
          const pathParts = url.pathname.split('/');
          const deliveryId = pathParts[pathParts.length - 1]; // Last part is delivery_id
          const webhookId = await this.extractIdFromPath(apiRequest);
          const delivery = await webhookModel.getDeliveryById(
            apiRequest.context!.tenant,
            webhookId,
            deliveryId,
          );
          
          if (!delivery) {
            throw new NotFoundError('Delivery not found');
          }

          return createSuccessResponse(delivery);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // WEBHOOK TEMPLATES
  // ============================================================================

  /**
   * List webhook templates
   */
  listTemplates() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const templates = await this.webhookService.listWebhookTemplates(apiRequest.context!.tenant);
          
          return createSuccessResponse(templates.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create webhook template
   */
  createTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions - webhook templates require system settings permissions
          await this.checkPermission(apiRequest, 'system_settings');

          const templateData = await this.validateData(apiRequest, webhookTemplateSchema.omit({ 
            template_id: true, 
            created_at: true, 
            updated_at: true 
          }));
          
          const template = await this.webhookService.createWebhookTemplate(
            templateData,
            apiRequest.context!.tenant,
            apiRequest.context!.userId
          );
          
          return createSuccessResponse(template.data, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get webhook template detail. Templates are not persisted, so an id never resolves: 404.
   */
  getTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, 'read');

          const templateId = this.extractTemplateIdFromPath(apiRequest);
          const template = await this.webhookService.getWebhookTemplate(templateId, apiRequest.context!.tenant);

          return createSuccessResponse(template.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update webhook template. Not implemented (no template storage): 501 after the RBAC check.
   */
  updateTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, 'system_settings');

          const templateId = this.extractTemplateIdFromPath(apiRequest);
          const templateData = await this.validateData(apiRequest, webhookTemplateSchema.omit({
            template_id: true,
            created_at: true,
            updated_at: true
          }).partial());

          const template = await this.webhookService.updateWebhookTemplate(
            templateId,
            templateData,
            apiRequest.context!.tenant,
            apiRequest.context!.userId
          );

          return createSuccessResponse(template.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete webhook template. Not implemented (no template storage): 501 after the RBAC check.
   */
  deleteTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, 'system_settings');

          const templateId = this.extractTemplateIdFromPath(apiRequest);
          await this.webhookService.deleteWebhookTemplate(
            templateId,
            apiRequest.context!.tenant,
            apiRequest.context!.userId
          );

          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create webhook from template
   */
  useTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'create');

          const url = new URL(apiRequest.url);
          const pathParts = url.pathname.split('/');
          const templateIndex = pathParts.findIndex(part => part === 'templates');
          const templateId = pathParts[templateIndex + 1];

          const data = await this.validateData(apiRequest, z.object({
            name: z.string().min(1),
            url: z.string().url(),
            custom_config: z.record(z.string(), z.any()).optional()
          }));
          
          const webhook = await this.webhookService.createWebhookFromTemplate(
            templateId,
            data,
            apiRequest.context!.tenant,
            apiRequest.context!.userId
          );
          
          return createSuccessResponse(webhook.data, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // ANALYTICS AND MONITORING
  // ============================================================================

  /**
   * Get webhook analytics
   */
  getAnalytics() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'analytics');

          const query = this.validateQuery(apiRequest, webhookAnalyticsSchema
            .omit({ metrics: true })
            .extend({ owner_kind: webhookOwnerScopeSchema.default('tenant') }));
          
          const analytics = await this.webhookService.getWebhookAnalytics(
            query.webhook_id,
            query.date_from || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
            query.date_to || new Date().toISOString(),
            apiRequest.context!.tenant,
            query.owner_kind
          );
          
          return createSuccessResponse(analytics.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get analytics for specific webhook
   */
  getWebhookAnalytics() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'analytics');

          const id = await this.extractIdFromPath(apiRequest);
          const query = this.validateQuery(apiRequest, z.object({
            date_from: z.string().datetime(),
            date_to: z.string().datetime()
          }));
          
          const analytics = await this.webhookService.getWebhookAnalytics(
            id,
            query.date_from || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
            query.date_to || new Date().toISOString(),
            apiRequest.context!.tenant
          );
          
          return createSuccessResponse(analytics.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get webhook health status for specific webhook
   */
  getHealth() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const webhook = await webhookModel.getById(id, apiRequest.context!.tenant);
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }

          const successRate = webhook.totalDeliveries > 0
            ? webhook.successfulDeliveries / webhook.totalDeliveries
            : 1;
          const status =
            !webhook.isActive || webhook.autoDisabledAt
              ? 'disabled'
              : webhook.lastFailureAt
                && (!webhook.lastSuccessAt || webhook.lastFailureAt > webhook.lastSuccessAt)
                ? 'failing'
                : 'healthy';
          const health = {
            webhook_id: webhook.webhookId,
            status,
            is_active: webhook.isActive,
            auto_disabled_at: webhook.autoDisabledAt,
            total_deliveries: webhook.totalDeliveries,
            successful_deliveries: webhook.successfulDeliveries,
            failed_deliveries: webhook.failedDeliveries,
            success_rate: successRate,
            last_delivery_at: webhook.lastDeliveryAt,
            last_success_at: webhook.lastSuccessAt,
            last_failure_at: webhook.lastFailureAt,
            checked_at: new Date().toISOString(),
          };
          
          return createSuccessResponse(health);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get system-wide webhook health status
   */
  getSystemHealth() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          // TODO: Implement getSystemWebhookHealth method in WebhookService
          const health = { 
            data: { 
              status: 'healthy', 
              total_webhooks: 0, 
              active_webhooks: 0,
              failed_webhooks: 0,
              last_check: new Date().toISOString() 
            } 
          }; // Temporary stub
          
          return createSuccessResponse(health.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // BULK OPERATIONS
  // ============================================================================

  /**
   * Perform bulk operations on webhooks
   */
  bulkOperation() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'bulk_update');

          const bulkData = await this.validateData(apiRequest, bulkWebhookOperationSchema);
          
          const result = await this.webhookService.bulkWebhookOperation(
            bulkData.operation,
            bulkData.webhook_ids,
            apiRequest.context!.tenant,
            bulkData.test_event_type,
            apiRequest.context!.userId
          );
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // SUBSCRIPTION MANAGEMENT
  // ============================================================================

  /**
   * List webhook subscriptions
   */
  getSubscriptions() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const webhook = await webhookModel.getById(id, apiRequest.context!.tenant);
          if (!webhook) {
            throw new NotFoundError('Webhook not found');
          }
          
          return createSuccessResponse({
            webhook_id: webhook.webhookId,
            event_types: webhook.eventTypes,
          });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create webhook subscription
   */
  createSubscription() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'manage_subscriptions');

          const id = await this.extractIdFromPath(apiRequest);
          const subscriptionData = await this.validateData(apiRequest, webhookSubscriptionSchema.omit({ 
            subscription_id: true,
            webhook_id: true,
            created_at: true,
            updated_at: true,
            tenant: true
          }));
          
          // TODO: Implement createWebhookSubscription method in WebhookService
          const subscription = { data: { subscription_id: 'sub_' + Date.now(), webhook_id: id } }; // Temporary stub
          
          return createSuccessResponse(subscription.data, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // EVENT FILTERING AND PAYLOAD TRANSFORMATION
  // ============================================================================

  /**
   * Test payload transformation for specific webhook
   */
  testTransform() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          const id = await this.extractIdFromPath(apiRequest);
          const { sample_event, transformation } = await this.validateData(apiRequest, z.object({
            sample_event: webhookEventSchema,
            transformation: z.object({
              template: z.string().optional(),
              include_fields: z.array(z.string()).optional(),
              exclude_fields: z.array(z.string()).optional(),
              custom_fields: z.record(z.string(), z.any()).optional()
            }).optional()
          }));
          
          // TODO: Implement testPayloadTransformation method in WebhookService
          const result = {
            data: {
              original_payload: sample_event,
              transformed_payload: {
                ...sample_event,
                ...(transformation?.custom_fields || {}),
                _transformation_applied: true,
                _timestamp: new Date().toISOString()
              },
              transformation_success: true,
              applied_transformations: {
                template_used: transformation?.template || null,
                fields_included: transformation?.include_fields || [],
                fields_excluded: transformation?.exclude_fields || [],
                custom_fields_added: Object.keys(transformation?.custom_fields || {})
              }
            }
          }; // Temporary stub
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Test payload transformation (webhook-agnostic)
   */
  testTransformGeneric() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          const { sample_event, transformation } = await this.validateData(apiRequest, z.object({
            sample_event: webhookEventSchema,
            transformation: z.object({
              template: z.string().optional(),
              include_fields: z.array(z.string()).optional(),
              exclude_fields: z.array(z.string()).optional(),
              custom_fields: z.record(z.string(), z.any()).optional()
            }).optional()
          }));
          
          // TODO: Implement testPayloadTransformation method in WebhookService
          const result = {
            data: {
              original_payload: sample_event,
              transformed_payload: {
                ...sample_event,
                ...(transformation?.custom_fields || {}),
                _transformation_applied: true,
                _timestamp: new Date().toISOString()
              },
              transformation_success: true,
              applied_transformations: {
                template_used: transformation?.template || null,
                fields_included: transformation?.include_fields || [],
                fields_excluded: transformation?.exclude_fields || [],
                custom_fields_added: Object.keys(transformation?.custom_fields || {})
              }
            }
          }; // Temporary stub
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Test event filtering for specific webhook
   */
  testFilter() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          const id = await this.extractIdFromPath(apiRequest);
          const { sample_event, filter } = await this.validateData(apiRequest, z.object({
            sample_event: webhookEventSchema,
            filter: z.object({
              entity_types: z.array(z.string()).optional(),
              entity_ids: z.array(z.string().guid()).optional(),
              conditions: z.array(z.object({
                field: z.string(),
                operator: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'greater_than', 'less_than', 'in', 'not_in']),
                value: z.any().optional()
              })).optional(),
              tags: z.array(z.string()).optional()
            }).optional()
          }));
          
          // TODO: Implement testEventFilter method in WebhookService
          const result = {
            data: {
              event_matches_filter: true,
              filter_applied: {
                entity_types: filter?.entity_types || [],
                entity_ids: filter?.entity_ids || [],
                conditions_met: (filter?.conditions || []).map((condition: any) => ({
                  field: condition.field,
                  operator: condition.operator,
                  value: condition.value,
                  result: true
                })),
                tags_matched: filter?.tags || []
              },
              sample_event: sample_event,
              filter_evaluation: {
                passed: true,
                reason: 'Event matches all filter criteria',
                matched_conditions: filter?.conditions?.length || 0,
                total_conditions: filter?.conditions?.length || 0
              }
            }
          }; // Temporary stub
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Test event filtering (webhook-agnostic)
   */
  testFilterGeneric() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'test');

          const { sample_event, filter } = await this.validateData(apiRequest, z.object({
            sample_event: webhookEventSchema,
            filter: z.object({
              entity_types: z.array(z.string()).optional(),
              entity_ids: z.array(z.string().guid()).optional(),
              conditions: z.array(z.object({
                field: z.string(),
                operator: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'greater_than', 'less_than', 'in', 'not_in']),
                value: z.any().optional()
              })).optional(),
              tags: z.array(z.string()).optional()
            }).optional()
          }));
          
          // TODO: Implement testEventFilter method in WebhookService
          const result = {
            data: {
              event_matches_filter: true,
              filter_applied: {
                entity_types: filter?.entity_types || [],
                entity_ids: filter?.entity_ids || [],
                conditions_met: (filter?.conditions || []).map((condition: any) => ({
                  field: condition.field,
                  operator: condition.operator,
                  value: condition.value,
                  result: true
                })),
                tags_matched: filter?.tags || []
              },
              sample_event: sample_event,
              filter_evaluation: {
                passed: true,
                reason: 'Event matches all filter criteria',
                matched_conditions: filter?.conditions?.length || 0,
                total_conditions: filter?.conditions?.length || 0
              }
            }
          }; // Temporary stub
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // WEBHOOK SECURITY AND VERIFICATION
  // ============================================================================

  /**
   * Verify webhook signature
   */
  verifySignature() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'verify');

          const signatureData = await this.validateData(apiRequest, webhookSignatureSchema);
          const secret = await this.resolveWebhookVerificationSecret(
            apiRequest.context!.tenant,
            signatureData.webhook_id,
            signatureData.secret_vault_path,
          );
          const signatureHeader = this.normalizeSignatureHeader(
            signatureData.signature,
            signatureData.timestamp,
          );
          const valid = signatureData.algorithm === 'sha256'
            && verifyAlgaWebhookSignature(signatureHeader, signatureData.body, secret);
          
          return createSuccessResponse({ valid });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Rotate webhook secret
   */
  rotateSecret() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'manage_security');

          const id = await this.extractIdFromPath(apiRequest);
          const newSecret = crypto.randomBytes(32).toString('base64url');
          const updatedWebhook = await webhookModel.update(id, apiRequest.context!.tenant, {
            signingSecret: newSecret,
          });

          if (!updatedWebhook) {
            throw new NotFoundError('Webhook not found');
          }
          
          return createSuccessResponse({
            webhook_id: id,
            signing_secret: newSecret,
          });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // SEARCH AND DISCOVERY
  // ============================================================================

  /**
   * Search webhooks
   */
  search() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const searchParams = this.validateQuery(apiRequest, webhookSearchSchema);
          
          // TODO: Implement searchWebhooks method in WebhookService
          const results = { data: [], pagination: { page: 1, limit: 25, total: 0 } }; // Temporary stub
          
          return createPaginatedResponse(
            results.data,
            results.pagination.total,
            results.pagination.page,
            results.pagination.limit
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Export webhooks
   */
  export() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'export');

          const exportParams = this.validateQuery(apiRequest, z.object({
            format: z.enum(['json', 'csv', 'yaml']).default('json'),
            include_secrets: z.boolean().default(false),
            webhook_ids: z.array(z.string().guid()).optional()
          }));
          
          // TODO: Implement exportWebhooks method in WebhookService
          const exportData = { data: [] }; // Temporary stub
          
          return createSuccessResponse(exportData.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  private normalizeSignatureHeader(signature: string, timestamp?: number): string {
    if (signature.includes('v1=')) {
      return signature;
    }

    if (typeof timestamp === 'number') {
      return `t=${timestamp},v1=${signature}`;
    }

    return signature;
  }

  private async resolveWebhookVerificationSecret(
    tenantId: string,
    webhookId?: string,
    secretVaultPath?: string,
  ): Promise<string> {
    if (webhookId) {
      const secret = await webhookModel.getSigningSecret(webhookId, tenantId);
      if (!secret) {
        throw new NotFoundError('Webhook signing secret not found');
      }
      return secret;
    }

    if (secretVaultPath) {
      const secretProvider = await getSecretProviderInstance();
      const secret = await secretProvider.getTenantSecret(
        tenantId,
        path.posix.basename(secretVaultPath),
      );

      if (!secret) {
        throw new NotFoundError('Webhook signing secret not found');
      }

      return secret;
    }

    throw new ValidationError('webhook_id or secret_vault_path is required');
  }

  // ============================================================================
  // WEBHOOK EVENTS AND TRIGGERS
  // ============================================================================

  /**
   * List available webhook events
   */
  listEvents() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'read');

          const events = [...WEBHOOK_EVENT_NAMES];
          
          return createSuccessResponse(events);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Manually trigger webhook event
   */
  triggerEvent() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Run within tenant context
        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Check permissions
          await this.checkPermission(apiRequest, 'trigger');

          const eventData = await this.validateData(apiRequest, webhookEventSchema);
          
          // TODO: Implement triggerWebhookEvent method in WebhookService
          const result = { data: { event_id: 'event_' + Date.now(), triggered: true } }; // Temporary stub
          
          return createSuccessResponse(result.data);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // HELPER METHODS
  // ============================================================================

  /**
   * Validate request data
   */
  private async validateData(req: ApiRequest, schema: z.ZodSchema): Promise<any> {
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
  private validateQuery(req: ApiRequest, schema: z.ZodSchema): any {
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
}
