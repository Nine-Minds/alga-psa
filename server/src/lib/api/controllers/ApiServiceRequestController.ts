/**
 * API Service Request Controller
 * MSP "on behalf of a client contact" surface:
 *   GET  /api/v1/service-requests/catalog?clientId=&contactId=
 *   POST /api/v1/service-requests/{definitionId}/submissions
 *
 * Thin over lib/service-requests/mspSubmissions.ts, the same functions the MSP UI calls.
 * RBAC: the shared MSP submit gate (lib/service-requests/mspSubmitPermissions.ts) - catalog needs
 * client:read + contact:read; a submission also needs ticket:create. Not `service:*` (catalog authoring).
 */

import { NextRequest, NextResponse } from 'next/server';
import { ZodError, type ZodSchema } from 'zod';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { getConnection } from '../../db/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { ApiBaseController } from './ApiBaseController';
import {
  AuthenticatedApiRequest,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  createSuccessResponse,
  handleApiError,
} from '../middleware/apiMiddleware';
import {
  serviceRequestCatalogQuerySchema,
  serviceRequestSubmissionBodySchema,
  serviceRequestSubmissionParamsSchema,
} from '../schemas/serviceRequestSubmission';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { MSP_CATALOG_PERMISSIONS, MSP_SUBMIT_PERMISSIONS } from '../../service-requests/mspSubmitPermissions';
import {
  requireContactInReadScope,
  requireMspSubmitAccess,
  ServiceRequestPermissionError,
} from '../../service-requests/servicePermission';
import {
  completeMspSubmission,
  listDefinitionsForRequester,
  MspSubmissionError,
  resolveRequesterForMspSubmission,
  submitOnBehalfOfMsp,
} from '../../service-requests/mspSubmissions';

export class ApiServiceRequestController extends ApiBaseController {
  constructor() {
    super({} as any, { resource: 'service_request' });
  }

  // LEVERAGE: friction api-controller-multi-permission — ApiBaseController.checkPermission takes one resource:action; this surface needs a set (ticket:create + client:read + contact:read), so the check is overridden here instead of expressed in controller options. The rule itself (MSP user + set) is shared via requireMspSubmitAccess.
  protected async checkPermission(req: AuthenticatedApiRequest, action: string): Promise<void> {
    if (!req.context.user) throw new UnauthorizedError('User context required');
    const required = action === 'create' ? MSP_SUBMIT_PERMISSIONS : MSP_CATALOG_PERMISSIONS;
    const knex = await getConnection(req.context.tenant);
    try {
      // Same rule as the MSP UI actions (client-type users rejected, then the permission set); only the
      // permission check differs: the API context also requires a via-principal to hold each permission.
      await requireMspSubmitAccess(
        req.context.user as { user_type?: string },
        required,
        (resource, act) => hasApiContextPermission(req.context, resource, act, knex),
      );
    } catch (error) {
      if (error instanceof ServiceRequestPermissionError) throw new ForbiddenError(error.message);
      throw error;
    }
  }

  private async parseBody<T>(req: AuthenticatedApiRequest, schema: ZodSchema<T>): Promise<T> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError('Request body must be valid JSON');
    }
    try {
      return schema.parse(body);
    } catch (error) {
      if (error instanceof ZodError) throw new ValidationError('Validation failed', error.issues);
      throw error;
    }
  }

  private run(
    action: 'read' | 'create',
    handler: (apiRequest: AuthenticatedApiRequest) => Promise<NextResponse>,
  ) {
    return async (req: NextRequest, _routeContext?: unknown): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, action);
          return handler(apiRequest);
        });
      } catch (error) {
        return handleApiError(mapMspSubmissionError(error));
      }
    };
  }

  /** GET /api/v1/service-requests/catalog - what the contact would see in the portal. */
  catalog() {
    return this.run('read', async (apiRequest) => {
      const { clientId, contactId } = this.validateQuery(apiRequest, serviceRequestCatalogQuerySchema) as {
        clientId: string;
        contactId: string;
      };
      const { tenant, userId } = apiRequest.context;
      const { knex } = await createTenantKnex();
      await requireContactInReadScope(knex, tenant, apiRequest.context.user as unknown as IUserWithRoles, contactId);
      const requester = await resolveRequesterForMspSubmission(knex, tenant, clientId, contactId, userId);
      const items = await listDefinitionsForRequester(knex, tenant, requester);
      return createSuccessResponse(items, 200, undefined, apiRequest);
    });
  }

  /** POST /api/v1/service-requests/{definitionId}/submissions */
  submit() {
    return this.run('create', async (apiRequest) => {
      const parts = new URL(apiRequest.url).pathname.split('/').filter(Boolean);
      const definitionId = serviceRequestSubmissionParamsSchema.safeParse({
        definitionId: parts[parts.lastIndexOf('service-requests') + 1],
      });
      if (!definitionId.success) throw new ValidationError('Invalid service request definition ID format');
      const body = await this.parseBody(apiRequest, serviceRequestSubmissionBodySchema);
      const { tenant, userId } = apiRequest.context;

      const { knex } = await createTenantKnex();
      try {
        const recorded = await withTransaction(knex, async (trx) => {
          await requireContactInReadScope(trx, tenant, apiRequest.context.user as unknown as IUserWithRoles, body.contactId);
          const requester = await resolveRequesterForMspSubmission(trx, tenant, body.clientId, body.contactId, userId);
          return submitOnBehalfOfMsp({
            knex: trx,
            tenant,
            definitionId: definitionId.data.definitionId,
            requester,
            payload: body.payload,
            clientSubmissionKey: body.clientSubmissionKey ?? null,
            // Run after commit, on the plain connection (workflow launch is visible to other connections).
            deferExecution: true,
          });
        });
        const result = await completeMspSubmission(knex, tenant, recorded);
        return createSuccessResponse(
          {
            submissionId: result.submissionId,
            executionStatus: result.executionStatus,
            ticketId: result.createdTicketId ?? null,
            paymentLink: result.paymentLink,
          },
          result.replayed ? 200 : 201,
          undefined,
          apiRequest,
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Submission validation failed:')) {
          throw new ValidationError(error.message);
        }
        throw error;
      }
    });
  }
}

/** A contact outside the client, or a definition the contact cannot see, is a 404 - never a hint about why. */
function mapMspSubmissionError(error: unknown): unknown {
  return error instanceof MspSubmissionError ? new NotFoundError(error.message) : error;
}
