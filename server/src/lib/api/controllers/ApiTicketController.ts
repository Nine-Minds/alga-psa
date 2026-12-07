/**
 * API Ticket Controller V2
 * Simplified version with proper API key authentication
 */

import { parseClientVisibleFormField } from '../schemas/documentAttach';
import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController, AuthenticatedApiRequest } from './ApiBaseController';
import { TicketService, type TicketDocumentVariant } from '../services/TicketService';
import { BUNDLE_PROPAGATION_AUTHORITY_MESSAGE } from '@alga-psa/tickets/lib/ticketBundlePropagation';
import { assertAllTicketsAllowed } from '@alga-psa/tickets/lib/ticketRecordAuthorization';

const BUNDLE_VIEW_AUTHORIZED_MARK = Symbol.for('alga.ticketService.bundleViewAuthorized');
import { 
  createTicketRequestSchema, updateTicketSchema, ticketListQuerySchema, ticketSearchSchema, ticketStatsResponseSchema, createTicketMaterialSchema, createTicketCommentSchema, updateTicketCommentSchema, updateTicketStatusSchema, updateTicketAssignmentSchema, createTicketFromAssetSchema, linkTicketAssetSchema, addTicketAgentSchema, addTicketWatcherSchema, updateTicketWatcherSchema, removeTicketWatcherQuerySchema, assignTicketTeamSchema, removeTicketTeamSchema, createTicketChecklistItemSchema, updateTicketChecklistCompletionSchema,
  createExternalLinkSchema, updateExternalLinkSchema, externalLinkLookupQuerySchema,
} from '../schemas/ticket';
import { uuidSchema } from '../schemas/common';
import { 
  ApiKeyServiceForApi 
} from '../../services/apiKeyServiceForApi';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { 
  runWithTenant 
} from '../../db';
import {
  getConnection
} from '../../db/db';
import { 
  hasPermission 
} from '../../auth/rbac';
import {
  authorizeApiResource,
  createRestTicketRecordDecider,
  isAuthorizedProjectionFieldReadable,
  projectApiResourceRead,
  projectApiResourceReads,
  reprojectUnderDecision,
  reprojectUnderDecisions,
  type AuthorizedProjection,
} from './authorizationKernel';
import {
  TICKET_DOCUMENT_DOWNLOAD_SOURCE,
  TICKET_DOCUMENT_SOURCE,
  TICKET_DOCUMENT_VARIANT_SOURCES,
  TICKET_AGENT_RESPONSE_SOURCE,
  TICKET_CHECKLIST_ITEM_SOURCE,
  TICKET_COMMENT_SOURCE,
  TICKET_EXTERNAL_LINK_SOURCE,
  TICKET_EXTERNAL_LINK_LOOKUP_SOURCE,
  TICKET_MATERIAL_SOURCE,
  TICKET_RECORD_SOURCE,
  TICKET_WATCHER_SOURCE,
  TICKET_TIME_ENTRIES_RESPONSE_SOURCE,
  TICKET_ASSETS_RESPONSE_SOURCE,
  type RedactableRecordSource,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { createProjectedFileResponse, createProjectedPreviewResponse } from '../utils/projectedFileResponse';
import { buildTicketRecordContext } from './recordContexts';
import { getAuthorizationKernel } from 'server/src/lib/authorization/kernel';
import { buildProjectedPage } from '@alga-psa/authorization/pagination';
import { resolveDefaultBuiltinRelationshipRules } from '@alga-psa/authorization/kernel';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { resolveAssetAuthorizationRecords } from '@alga-psa/assets/lib/assetReadAuthorization';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { buildTicketReadSqlNarrower } from '@alga-psa/authorization/ticketReadAuthorization';
import { type TenantScopedQuery, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { fetchTimeEntriesForTicketCore } from '@alga-psa/scheduling/actions/timeEntryTicketActions';
import { ApiRequest, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, buildAuthenticatedApiContext, createPaginatedResponse, createServerActionErrorResponse, createSuccessResponse, handleApiError, isServerActionErrorResult } from '../middleware/apiMiddleware';
import {
  createBundleSchema,
  addBundleChildrenSchema,
  promoteBundleMasterSchema,
  updateBundleSettingsSchema
} from '../schemas/ticketBundle';
import { ZodError } from 'zod';
import {
  addChecklistItem,
  getTicketChecklistItems,
  setChecklistItemCompleted,
} from '@alga-psa/tickets/actions/checklists/ticketChecklistActions';
import {
  addExternalLink,
  findTicketByExternalLink,
  getTicketExternalLinks,
  removeExternalLink,
  updateExternalLink,
} from '@alga-psa/tickets/actions/externalLinks/externalLinkActions';

// Resolve a read-authorization predicate that mirrors the global authorization
// kernel for ticket:read. The built-in rules come from the same subject-aware
// default resolver the kernel factories use: client subjects resolve to a
// same_client rule, internal subjects to an empty set (bundle narrowing only —
// empty in CE, populated in EE). Returns null when a rule isn't representable in
// SQL so the caller falls back to the per-row JS kernel. RBAC is gated upstream
// by checkPermission('read'), exactly as the per-row path relies on.
export async function resolveTicketReadAuthorizationApplier(
  apiRequest: AuthenticatedApiRequest,
  knex: Knex,
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
): Promise<((query: TenantScopedQuery, alias?: string) => void) | null> {
  const subject = await resolveAuthorizationSubject(knex, {
    tenant: apiRequest.context.tenant,
    user: apiRequest.context.user,
    apiKeyId: apiRequest.context.apiKeyId,
    requestCache,
  });

  const bundleRules = await resolveBundleNarrowingRulesForEvaluation(knex, {
    subject,
    resource: { type: 'ticket', action: 'read' },
    requestCache,
    knex,
  });
  const builtinRules = resolveDefaultBuiltinRelationshipRules({
    subject,
    resource: { type: 'ticket', action: 'read' },
  });

  // Redactions can also come from the builtin provider's resolver, which no rule list reveals. Ask the kernel the same
  // question the projector will ask (field redactions for this subject on tickets); anything non-empty means the SQL
  // path would serialize rows the projector redacts, so the per-row path must run instead.
  const kernel = await getAuthorizationKernel();
  const builtinRedactions = await kernel.resolveFieldRedactions({
    knex: knex as any,
    subject,
    requestCache,
    resource: { type: 'ticket', action: 'read' },
    record: { id: '00000000-0000-0000-0000-000000000000' },
  });

  return buildTicketReadSqlNarrower(knex, {
    subject,
    bundleRules,
    builtinRules,
    builtinRedactedFields: builtinRedactions,
  });
}

export class ApiTicketController extends ApiBaseController {
  private ticketService: TicketService;

  constructor() {
    const ticketService = new TicketService();
    
    super(ticketService, {
      resource: 'ticket',
      createSchema: createTicketRequestSchema,
      updateSchema: updateTicketSchema,
      querySchema: ticketListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read'
      }
    });
    
    this.ticketService = ticketService;
  }

  /** Denied OR suppressed answers 404 (403 would confirm the ticket exists); row-independent RBAC 403 happens earlier. */
  private async assertTicketReadAllowed(
    apiRequest: AuthenticatedApiRequest,
    ticketId: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const ticket = await this.ticketService.getById(ticketId, apiRequest.context);
    if (!ticket) {
      throw new NotFoundError('ticket not found');
    }

    const projection = await projectApiResourceRead({
      knex: resolvedKnex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'ticket',
      record: ticket as Record<string, any>,
    });

    if (!projection) {
      throw new NotFoundError('ticket not found');
    }

    return projection;
  }

  private async assertTicketDocumentReadAllowed(
    ticketGate: AuthorizedProjection<Record<string, any>>,
    ticketId: string,
    documentId: string,
    context: AuthenticatedApiRequest['context'],
    source: RedactableRecordSource,
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const documents = await this.ticketService.getTicketDocuments(ticketId, context);
    const document = documents.find((item) => item.document_id === documentId);
    const projection = document
      ? reprojectUnderDecision(ticketGate, document as Record<string, any>, source)
      : null;

    if (!projection) {
      throw new NotFoundError('Document not found');
    }

    return projection;
  }

  private async assertTicketMutationAllowed(
    apiRequest: AuthenticatedApiRequest,
    ticketId: string,
    action: 'update' | 'delete',
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const ticket = await this.ticketService.getById(ticketId, apiRequest.context);
    if (!ticket) {
      throw new NotFoundError('ticket not found');
    }

    return this.assertTicketMutationRecordAllowed(apiRequest, ticket as Record<string, any>, action, resolvedKnex);
  }

  private async assertTicketMutationRecordAllowed(
    apiRequest: AuthenticatedApiRequest,
    ticketRow: Record<string, any>,
    action: 'update' | 'delete',
    resolvedKnex: Knex | Knex.Transaction,
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    // Must still be readable, then authorized against the mutation action's scope.
    const recordContext = buildTicketRecordContext(ticketRow);
    const projection = await projectApiResourceRead({
      knex: resolvedKnex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'ticket',
      record: ticketRow,
      recordContext,
    });
    if (!projection) {
      throw new NotFoundError('ticket not found');
    }

    const allowed = await authorizeApiResource({
      knex: resolvedKnex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      resource: 'ticket',
      action,
      recordContext,
    });
    if (!allowed) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} ticket`);
    }

    return projection;
  }

  /** Reauthorize the locked row and retain that exact policy for the mutation response. */
  private buildTicketAuthorizeHook(
    apiRequest: AuthenticatedApiRequest,
    action: 'update' | 'delete',
    retain: (projection: AuthorizedProjection<Record<string, any>>) => void,
  ) {
    return async (ticket: Record<string, any>, trx: Knex.Transaction): Promise<void> => {
      retain(await this.assertTicketMutationRecordAllowed(apiRequest, ticket, action, trx));
    };
  }

  /** Authorizes every child in a sync-mode bundle propagation write set using the REST update decider. */
  private buildBundlePropagationAuthorizeHook(apiRequest: AuthenticatedApiRequest) {
    const decider = createRestTicketRecordDecider({
      user: apiRequest.context.user,
      userId: apiRequest.context.userId,
      apiKeyId: apiRequest.context.apiKeyId,
    });
    return async (writeSet: ReadonlyArray<{ ticket_id: string }>, trx: Knex.Transaction): Promise<void> => {
      await assertAllTicketsAllowed({
        trx,
        tenant: apiRequest.context.tenant,
        ticketIds: writeSet.map((child) => child.ticket_id),
        action: 'update',
        decider,
        createDeniedError: () => new ForbiddenError(BUNDLE_PROPAGATION_AUTHORITY_MESSAGE),
      });
    };
  }

  /** Transaction-aware bulk ticket mutation guard for REST bundle endpoints. */
  private buildRestBundleUpdateGuard(apiRequest: AuthenticatedApiRequest) {
    const decider = createRestTicketRecordDecider({
      user: apiRequest.context.user,
      userId: apiRequest.context.userId,
      apiKeyId: apiRequest.context.apiKeyId,
    });
    return async (trx: Knex.Transaction, ticketIds: readonly string[]): Promise<void> => {
      await assertAllTicketsAllowed({
        trx,
        tenant: apiRequest.context.tenant,
        ticketIds,
        action: 'update',
        decider,
        lock: true,
        createDeniedError: () => new NotFoundError('Ticket not found'),
      });
    };
  }

  private async filterAuthorizedTickets(
    apiRequest: AuthenticatedApiRequest,
    tickets: Record<string, any>[],
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (tickets.length === 0) {
      return [];
    }

    return projectApiResourceReads({
      knex: knex ?? await getConnection(apiRequest.context.tenant),
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'ticket',
      records: tickets,
    });
  }

  private async listAllAuthorizedTickets(
    apiRequest: AuthenticatedApiRequest,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const authorizedTickets: AuthorizedProjection<Record<string, any>>[] = [];
    const pageSize = 100;
    let page = 1;

    for (;;) {
      const result = await this.ticketService.list({ page, limit: pageSize }, apiRequest.context);
      if (!Array.isArray(result.data) || result.data.length === 0) {
        break;
      }

      authorizedTickets.push(
        ...(await this.filterAuthorizedTickets(apiRequest, result.data as Record<string, any>[], resolvedKnex))
      );

      if (page * pageSize >= result.total || result.data.length < pageSize) {
        break;
      }

      page += 1;
    }

    return authorizedTickets;
  }

  private extractChecklistItemId(req: NextRequest): string {
    const segments = new URL(req.url).pathname.split('/');
    const checklistIndex = segments.indexOf('checklist');
    const itemId = checklistIndex >= 0 ? segments[checklistIndex + 1] : undefined;
    if (!itemId || !uuidSchema.safeParse(itemId).success) {
      throw new ValidationError('Validation failed', [
        { path: ['itemId'], message: 'A valid checklist item ID is required' },
      ]);
    }
    return itemId;
  }

  private extractExternalLinkId(req: NextRequest): string {
    const segments = new URL(req.url).pathname.split('/');
    const linksIndex = segments.indexOf('external-links');
    const linkId = linksIndex >= 0 ? segments[linksIndex + 1] : undefined;
    if (!linkId || !uuidSchema.safeParse(linkId).success) {
      throw new ValidationError('Validation failed', [
        { path: ['linkId'], message: 'A valid external link ID is required' },
      ]);
    }
    return linkId;
  }

  /**
   * Aggregates over authorized ticket projections. An aggregate is emitted only when every source field it is computed
   * from is readable on every row under that row's retained policy; otherwise it is omitted, never counted from the
   * redacted (absent) values, which would report fabricated numbers (e.g. hidden assignees counted as unassigned).
   */
  private buildTicketStatsFromAuthorizedRows(tickets: AuthorizedProjection<Record<string, any>>[]) {
    const visible = (fields: string[]) => tickets.every((ticket) =>
      fields.every((field) => isAuthorizedProjectionFieldReadable(ticket, field, TICKET_RECORD_SOURCE)));
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const startOfWeek = new Date(startOfToday);
    startOfWeek.setDate(startOfWeek.getDate() - 7);

    const startOfMonth = new Date(startOfToday);
    startOfMonth.setDate(startOfMonth.getDate() - 30);

    const countBy = (key: (ticket: Record<string, any>) => string | null) => tickets.reduce((acc: Record<string, number>, ticket) => {
      const value = key(ticket);
      if (value === null) return acc;
      acc[value] = (acc[value] ?? 0) + 1;
      return acc;
    }, {});

    const stats: Record<string, unknown> = { total_tickets: tickets.length };
    if (visible(['status_is_closed'])) {
      stats.open_tickets = tickets.filter((ticket) => ticket.status_is_closed === false).length;
      stats.closed_tickets = tickets.filter((ticket) => ticket.status_is_closed === true).length;
    }
    if (visible(['status_is_closed', 'due_date'])) stats.overdue_tickets = 0;
    if (visible(['assigned_to', 'assigned_to_name'])) stats.unassigned_tickets = tickets.filter((ticket) => !ticket.assigned_to).length;
    if (visible(['status_id', 'status_name'])) stats.tickets_by_status = countBy((ticket) => String(ticket.status_id ?? ticket.status_name ?? 'unknown'));
    if (visible(['priority_name'])) stats.tickets_by_priority = countBy((ticket) => String(ticket.priority_name ?? 'unknown'));
    if (visible(['category_name'])) stats.tickets_by_category = countBy((ticket) => (ticket.category_name ? String(ticket.category_name) : null));
    if (visible(['board_name'])) stats.tickets_by_board = countBy((ticket) => String(ticket.board_name ?? 'unknown'));
    if (visible(['status_is_closed', 'entered_at'])) stats.average_resolution_time = null;
    if (visible(['entered_at'])) {
      stats.tickets_created_today = tickets.filter((ticket) => new Date(ticket.entered_at) >= startOfToday).length;
      stats.tickets_created_this_week = tickets.filter((ticket) => new Date(ticket.entered_at) >= startOfWeek).length;
      stats.tickets_created_this_month = tickets.filter((ticket) => new Date(ticket.entered_at) >= startOfMonth).length;
    }
    return stats;
  }

  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.list || 'read');

          let validatedQuery = {};
          if (this.options.querySchema) {
            validatedQuery = this.validateQuery(apiRequest, this.options.querySchema);
          }

          const url = new URL(apiRequest.url);
          const page = parseInt(url.searchParams.get('page') || '1');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '25'), 100);
          const sort = url.searchParams.get('sort') || 'created_at';
          const order = (url.searchParams.get('order') || 'desc') as 'asc' | 'desc';
          const fields = (url.searchParams.get('fields') || '')
            .split(',')
            .map((f) => f.trim())
            .filter(Boolean);

          const filters: any = { ...validatedQuery };
          delete filters.page;
          delete filters.limit;
          delete filters.sort;
          delete filters.order;
          delete filters.fields;

          const knex = await getConnection(apiRequest.context.tenant);
          const requestCache = new RequestLocalAuthorizationCache();

          // Preferred path: push read-authorization into SQL so the database
          // paginates and counts only the authorized set (one data + one count
          // query, accurate total). RBAC was already enforced by checkPermission
          // above. Falls back to the per-row JS kernel when a narrowing rule
          // isn't representable in SQL.
          const applyAuthorization = await resolveTicketReadAuthorizationApplier(apiRequest, knex, requestCache);
          if (applyAuthorization) {
            const authorizedResult = await this.ticketService.list(
              {
                page,
                limit,
                filters,
                sort,
                order,
                fields: fields.length > 0 ? fields : undefined,
                applyAuthorization,
              },
              apiRequest.context
            );

            return createPaginatedResponse(
              authorizedResult.data,
              authorizedResult.total,
              page,
              limit,
              { sort, order, filters },
              apiRequest
            );
          }

          const authorizedPage = await buildProjectedPage<Record<string, any>, AuthorizedProjection<Record<string, any>>>({
            page,
            limit,
            fetchPage: (sourcePage, sourceLimit) =>
              this.ticketService.list(
                { page: sourcePage, limit: sourceLimit, filters, sort, order, fields: fields.length > 0 ? fields : undefined },
                apiRequest.context
              ),
            projectRecord: (ticket) =>
              projectApiResourceRead({
                knex,
                tenant: apiRequest.context.tenant,
                user: apiRequest.context.user,
                apiKeyId: apiRequest.context.apiKeyId,
                requestCache,
                kind: 'ticket',
                record: ticket,
              }),
            scanLimit: 100,
          });

          return createPaginatedResponse(
            authorizedPage.data,
            authorizedPage.total,
            page,
            limit,
            { sort, order, filters },
            apiRequest
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getById() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const id = await this.extractIdFromPath(apiRequest);
          const ticket = await this.assertTicketReadAllowed(apiRequest, id);

          return createSuccessResponse(ticket, 200, undefined, apiRequest as AuthenticatedApiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Search tickets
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          // Validate query
          let validatedQuery;
          try {
            const url = new URL(req.url);
            const query: Record<string, any> = {};
            url.searchParams.forEach((value, key) => {
              query[key] = value;
            });
            validatedQuery = ticketSearchSchema.parse(query);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Query validation failed', error.issues);
            }
            throw error;
          }

          const knex = await getConnection(apiRequest.context!.tenant);
          const result = await this.ticketService.search(
            validatedQuery,
            apiRequest.context!
          );
          const authorizedResult = await this.filterAuthorizedTickets(
            apiRequest,
            result as Record<string, any>[],
            knex,
          );

          return createSuccessResponse(authorizedResult);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get ticket statistics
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const knex = await getConnection(apiRequest.context!.tenant);
          const authorizedTickets = await this.listAllAuthorizedTickets(apiRequest, knex);
          const stats = this.buildTicketStatsFromAuthorizedRows(authorizedTickets);

          return createSuccessResponse(stats);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get ticket comments
   */
  getComments() {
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'read');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const searchParams = req.nextUrl.searchParams;
          const limitRaw = searchParams.get('limit');
          const offsetRaw = searchParams.get('offset');
          const orderRaw = searchParams.get('order');

          let limit: number | undefined;
          let offset: number | undefined;
          let order: 'asc' | 'desc' | undefined;

          if (limitRaw !== null) {
            const n = Number(limitRaw);
            if (!Number.isInteger(n) || n <= 0 || n > 200) {
              throw new ValidationError('Validation failed', [
                { path: ['limit'], message: 'limit must be an integer between 1 and 200' }
              ]);
            }
            limit = n;
          }

          if (offsetRaw !== null) {
            const n = Number(offsetRaw);
            if (!Number.isInteger(n) || n < 0) {
              throw new ValidationError('Validation failed', [
                { path: ['offset'], message: 'offset must be an integer >= 0' }
              ]);
            }
            offset = n;
          }

          if (orderRaw !== null) {
            if (orderRaw !== 'asc' && orderRaw !== 'desc') {
              throw new ValidationError('Validation failed', [
                { path: ['order'], message: "order must be 'asc' or 'desc'" }
              ]);
            }
            order = orderRaw;
          }

          const contentFormatRaw = searchParams.get('content_format');
          let contentFormat: 'full' | 'markdown' | undefined;
          if (contentFormatRaw !== null) {
            if (contentFormatRaw !== 'full' && contentFormatRaw !== 'markdown') {
              throw new ValidationError('Validation failed', [
                { path: ['content_format'], message: "content_format must be 'full' or 'markdown'" }
              ]);
            }
            contentFormat = contentFormatRaw;
          }

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const comments = await this.ticketService.getTicketComments(
            ticketId,
            apiRequest.context!,
            { limit, offset, order, contentFormat }
          );
          const projectedComments = reprojectUnderDecision(ticketGate, comments, TICKET_COMMENT_SOURCE);

          return createSuccessResponse(projectedComments, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List checklist items for a ticket.
   */
  getChecklist() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const checklist = await getTicketChecklistItems(ticketId);
          const projectedChecklist = reprojectUnderDecision(ticketGate, checklist, TICKET_CHECKLIST_ITEM_SOURCE);
          return createSuccessResponse(projectedChecklist, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add a manual checklist item to a ticket.
   */
  createChecklistItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const data = await this.validateData(apiRequest, createTicketChecklistItemSchema);

          const result = await addChecklistItem(ticketId, data);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }

          // Re-read through the canonical projection so every REST response
          // consistently includes the optional completion display name.
          const checklist = await getTicketChecklistItems(ticketId);
          const created = checklist.find((item) => item.checklist_item_id === result.checklist_item_id);
          if (!created) {
            throw new NotFoundError('Checklist item not found');
          }
          const projection = reprojectUnderDecision(ticketGate, created, TICKET_CHECKLIST_ITEM_SOURCE);
          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Complete or uncomplete a ticket checklist item.
   */
  updateChecklistItemCompletion() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const itemId = this.extractChecklistItemId(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const data = await this.validateData(apiRequest, updateTicketChecklistCompletionSchema);

          // Bind the item to the authorized ticket before calling the existing
          // item-ID mutation. This prevents an authorized ticket URL from being
          // paired with a checklist item on another, unauthorized ticket.
          const before = await getTicketChecklistItems(ticketId);
          if (!before.some((item) => item.checklist_item_id === itemId)) {
            throw new NotFoundError('Checklist item not found');
          }

          const result = await setChecklistItemCompleted(itemId, data.completed);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }

          const checklist = await getTicketChecklistItems(ticketId);
          const updated = checklist.find((item) => item.checklist_item_id === itemId);
          if (!updated) {
            throw new NotFoundError('Checklist item not found');
          }
          const projection = reprojectUnderDecision(ticketGate, updated, TICKET_CHECKLIST_ITEM_SOURCE);
          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List external system links for a ticket.
   */
  getExternalLinks() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const links = await getTicketExternalLinks(ticketId);
          if (isServerActionErrorResult(links)) {
            return createServerActionErrorResponse(links);
          }
          const projectedLinks = reprojectUnderDecision(ticketGate, links, TICKET_EXTERNAL_LINK_SOURCE);
          return createSuccessResponse(projectedLinks, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add a ticket- or comment-level external system link to a ticket.
   * Supply `entity_type: 'comment'` and `comment_id` to attach the reference to
   * one of the ticket's comments; otherwise the link is ticket-level.
   */
  createExternalLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const data = await this.validateData(apiRequest, createExternalLinkSchema);

          const result = await addExternalLink({ ticket_id: ticketId, ...data });
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }
          const projection = reprojectUnderDecision(ticketGate, result, TICKET_EXTERNAL_LINK_SOURCE);
          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update mutable fields on an external link belonging to the authorized ticket.
   */
  updateExternalLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const ticketId = await this.extractIdFromPath(apiRequest);
          const linkId = this.extractExternalLinkId(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const data = await this.validateData(apiRequest, updateExternalLinkSchema);

          const before = await getTicketExternalLinks(ticketId);
          if (isServerActionErrorResult(before) || !before.some((link) => link.link_id === linkId)) {
            throw new NotFoundError('External link not found');
          }

          const result = await updateExternalLink(linkId, data);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }
          const projection = reprojectUnderDecision(ticketGate, result, TICKET_EXTERNAL_LINK_SOURCE);
          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Remove an external link belonging to the authorized ticket.
   */
  deleteExternalLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const ticketId = await this.extractIdFromPath(apiRequest);
          const linkId = this.extractExternalLinkId(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const before = await getTicketExternalLinks(ticketId);
          if (isServerActionErrorResult(before) || !before.some((link) => link.link_id === linkId)) {
            throw new NotFoundError('External link not found');
          }

          const result = await removeExternalLink(linkId);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }
          const projection = reprojectUnderDecision(ticketGate, { link_id: linkId }, TICKET_EXTERNAL_LINK_SOURCE);
          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Look up the ticket (and link) that carries a given external record.
   * Dedupe primitive for inbound integrations.
   */
  findByExternalLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const data = await this.validateQuery(apiRequest, externalLinkLookupQuerySchema);

          const result = await findTicketByExternalLink({
            system: data.system,
            external_id: data.external_id,
            external_parent_id: data.external_parent_id ?? null,
          });
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }
          if (!result) {
            throw new NotFoundError('No ticket found for that external link');
          }

          // Authorize against the resolved ticket before leaking any link data:
          // a plain `ticket:read` grant is not enough for restricted principals.
          const knex = await getConnection(apiRequest.context.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, result.ticket_id, knex);
          const projection = reprojectUnderDecision(ticketGate, result, TICKET_EXTERNAL_LINK_LOOKUP_SOURCE);
          const predicate = reprojectUnderDecision(ticketGate, { ticket_id: result.ticket_id, link: data }, TICKET_EXTERNAL_LINK_LOOKUP_SOURCE);
          // A hit must not reveal a predicate value that the same decision hides in the response.
          const predicateLink = predicate?.link;
          if (!projection?.link || !predicateLink || Object.keys(data).some(key => !Object.hasOwn(predicateLink, key))) {
            throw new NotFoundError('No ticket found for that external link');
          }

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get ticket documents
   */
  getDocuments() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);
          const documents = await this.ticketService.getTicketDocuments(ticketId, apiRequest.context!);
          const projectedDocuments = reprojectUnderDecision(ticketGate, documents, TICKET_DOCUMENT_SOURCE);

          return createSuccessResponse(projectedDocuments, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get assets linked to a ticket
   */
  getAssets() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);
          // Response exposes asset records, so also require asset:read.
          if (!(await hasApiContextPermission(apiRequest.context!, 'asset', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read asset');
          }
          const assets = await this.ticketService.getTicketAssets(ticketId, apiRequest.context!);
          const recordContexts = await resolveAssetAuthorizationRecords(knex, apiRequest.context!.tenant, assets as any);
          const assetProjections = await projectApiResourceReads({
            knex,
            tenant: apiRequest.context!.tenant,
            user: apiRequest.context!.user,
            apiKeyId: apiRequest.context!.apiKeyId,
            kind: 'asset',
            records: assets,
            recordContextForRecord: (asset) => recordContexts.get(asset.asset_id),
          });
          const projectionsByAssetId = new Map(assetProjections.map((projection) => [projection.asset_id, projection]));
          const projections = assets.flatMap((asset) => {
            const assetProjection = projectionsByAssetId.get(asset.asset_id);
            if (!assetProjection) return [];
            const projection = reprojectUnderDecisions(
              [ticketGate, assetProjection], asset, TICKET_ASSETS_RESPONSE_SOURCE,
            );
            return projection ? [projection] : [];
          });

          return createSuccessResponse(projections, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Link an asset to a ticket
   */
  linkAsset() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          // Mutating the ticket's associations needs ticket:update; the asset is
          // only referenced, so asset:read is enough.
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          if (!(await hasApiContextPermission(apiRequest.context!, 'asset', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read asset');
          }

          const body = await req.json();
          const validation = linkTicketAssetSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const { asset_id, relationship_type, notes } = validation.data;
          const association = await this.ticketService.linkAsset(
            ticketId, { asset_id, relationship_type, notes }, apiRequest.context!
          );

          return createSuccessResponse(association, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Unlink an asset from a ticket
   */
  unlinkAsset() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          if (!(await hasApiContextPermission(apiRequest.context!, 'asset', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read asset');
          }

          // assetId is the path segment after "assets".
          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const assetsIndex = segments.indexOf('assets');
          const assetId = assetsIndex >= 0 ? segments[assetsIndex + 1] : undefined;

          if (!assetId) {
            throw new ValidationError('Validation failed', [
              { path: ['assetId'], message: 'asset ID is required' },
            ]);
          }

          await this.ticketService.unlinkAsset(ticketId, assetId, apiRequest.context!);

          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List a ticket's primary and additional agents
   */
  getAgents() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const agents = await this.ticketService.getTicketAgents(ticketId, apiRequest.context!);
          const projection = reprojectUnderDecision(ticketGate, agents as Record<string, any>, TICKET_AGENT_RESPONSE_SOURCE);

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add an additional agent to a ticket
   */
  addAgent() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const body = await req.json();
          const validation = addTicketAgentSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const agents = await this.ticketService.addTicketAgent(ticketId, validation.data, apiRequest.context!);
          const projection = reprojectUnderDecision(ticketGate, agents as Record<string, any>, TICKET_AGENT_RESPONSE_SOURCE);

          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Remove an additional agent from a ticket
   */
  removeAgent() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          // userId is the path segment after "agents".
          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const agentsIndex = segments.indexOf('agents');
          const userId = agentsIndex >= 0 ? segments[agentsIndex + 1] : undefined;

          if (!userId || !uuidSchema.safeParse(userId).success) {
            throw new ValidationError('Validation failed', [
              { path: ['userId'], message: 'A valid user ID is required' },
            ]);
          }

          await this.ticketService.removeTicketAgent(ticketId, userId, apiRequest.context!);

          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List a ticket's watchers
   */
  getWatchers() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const watchers = await this.ticketService.listWatchers(ticketId, apiRequest.context!);
          const projectedWatchers = reprojectUnderDecision(ticketGate, watchers, TICKET_WATCHER_SOURCE);

          return createSuccessResponse(projectedWatchers, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add a watcher (idempotent set-add) by contact_id, user_id or bare email
   */
  addWatcher() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const body = await req.json();
          const validation = addTicketWatcherSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const watchers = await this.ticketService.addWatcher(ticketId, validation.data, apiRequest.context!);

          // Set-add: always 200 with the full list, never 201.
          const projection = reprojectUnderDecision(ticketGate, watchers, TICKET_WATCHER_SOURCE);
          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Toggle a watcher active/inactive
   */
  updateWatcher() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const body = await req.json();
          const validation = updateTicketWatcherSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const watchers = await this.ticketService.setWatcherActive(ticketId, validation.data, apiRequest.context!);

          const projection = reprojectUnderDecision(ticketGate, watchers, TICKET_WATCHER_SOURCE);

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Remove a watcher by email (?email=, optional &silent=true)
   */
  removeWatcher() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const url = new URL(apiRequest.url || req.url);
          const validation = removeTicketWatcherQuerySchema.safeParse(
            Object.fromEntries(url.searchParams.entries())
          );
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const watchers = await this.ticketService.removeWatcher(
            ticketId,
            validation.data.email,
            validation.data.silent,
            apiRequest.context!
          );

          const projection = reprojectUnderDecision(ticketGate, watchers, TICKET_WATCHER_SOURCE);

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Assign a team to a ticket
   */
  assignTeam() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const body = await req.json();
          const validation = assignTicketTeamSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const ticket = await this.ticketService.assignTeam(ticketId, validation.data, apiRequest.context!);
          const projection = reprojectUnderDecision(ticketGate, ticket as Record<string, any>, TICKET_RECORD_SOURCE);

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Remove the team assignment from a ticket
   */
  removeTeam() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          // DELETE bodies are optional; no body means remove_all.
          let body: unknown = {};
          try {
            const raw = await req.text();
            if (raw.trim()) {
              body = JSON.parse(raw);
            }
          } catch {
            throw new ValidationError('Validation failed', [
              { path: [], message: 'Request body must be valid JSON' },
            ]);
          }

          const validation = removeTicketTeamSchema.safeParse(body);
          if (!validation.success) {
            throw new ValidationError('Validation failed', validation.error.issues);
          }

          const ticket = await this.ticketService.removeTeam(ticketId, validation.data, apiRequest.context!);
          const projection = reprojectUnderDecision(ticketGate, ticket as Record<string, any>, TICKET_RECORD_SOURCE);

          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Upload a ticket document
   */
  uploadDocument() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const formData = await req.formData();
          const file = formData.get('file');

          if (!(file instanceof File)) {
            throw new ValidationError('Validation failed', [
              { path: ['file'], message: 'file is required' },
            ]);
          }

          const isClientVisible = parseClientVisibleFormField(formData.get('is_client_visible'));

          const document = await this.ticketService.uploadTicketDocument(ticketId, file, apiRequest.context!, {
            commentAttachmentDraft: formData.get('commentAttachmentDraft') === 'true',
            isClientVisible,
          });

          const projection = reprojectUnderDecision(ticketGate, document, TICKET_DOCUMENT_SOURCE);

          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Download a ticket document
   */
  downloadDocument() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          // Extract documentId from the URL path segment after "documents/"
          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const docsIndex = segments.indexOf('documents');
          const documentId = docsIndex >= 0 ? segments[docsIndex + 1] : undefined;

          if (!documentId) {
            throw new ValidationError('Validation failed', [
              { path: ['documentId'], message: 'document ID is required' },
            ]);
          }

          const documentGate = await this.assertTicketDocumentReadAllowed(
            ticketGate, ticketId, documentId, apiRequest.context!, TICKET_DOCUMENT_DOWNLOAD_SOURCE,
          );
          const result = await this.ticketService.downloadTicketDocument(ticketId, documentId, apiRequest.context!);
          const metadata = reprojectUnderDecision(documentGate, {
            fileName: result.fileName,
            mimeType: result.mimeType,
            disposition: 'attachment' as const,
          }, TICKET_DOCUMENT_DOWNLOAD_SOURCE);
          if (!metadata) throw new NotFoundError('Document not found');

          return createProjectedFileResponse(req, result.buffer, metadata);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Serve a cached thumbnail or preview image for a ticket document
   */
  downloadDocumentVariant(variant: TicketDocumentVariant) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const docsIndex = segments.indexOf('documents');
          const documentId = docsIndex >= 0 ? segments[docsIndex + 1] : undefined;

          if (!documentId) {
            throw new ValidationError('Validation failed', [
              { path: ['documentId'], message: 'document ID is required' },
            ]);
          }

          const source = TICKET_DOCUMENT_VARIANT_SOURCES[variant];
          const documentGate = await this.assertTicketDocumentReadAllowed(
            ticketGate, ticketId, documentId, apiRequest.context!, source,
          );
          const result = await this.ticketService.downloadTicketDocumentVariant(ticketId, documentId, variant, apiRequest.context!);
          const metadata = reprojectUnderDecision(documentGate, {
            fileId: result.fileId,
            mimeType: result.mimeType,
          }, source);
          if (!metadata) throw new NotFoundError('Document not found');

          return createProjectedPreviewResponse(req, result.buffer, metadata);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete a ticket document
   */
  deleteDocument() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const docsIndex = segments.indexOf('documents');
          const documentId = docsIndex >= 0 ? segments[docsIndex + 1] : undefined;

          if (!documentId) {
            throw new ValidationError('Validation failed', [
              { path: ['documentId'], message: 'document ID is required' },
            ]);
          }

          await this.ticketService.deleteTicketDocument(ticketId, documentId, apiRequest.context!);

          return createSuccessResponse(null, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get time entries logged on a ticket. Returns the caller's own entries and,
   * for callers with `timesheet:read_all`, full detail for other team members'
   * entries. Otherwise an aggregated count + total minutes is returned in lieu
   * of individual entries.
   */
  getTimeEntries() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);

          const summary = await fetchTimeEntriesForTicketCore(
            apiRequest.context!.user!,
            apiRequest.context!.tenant,
            knex,
            ticketId,
          );

          return createSuccessResponse(
            reprojectUnderDecision(ticketGate, summary as Record<string, any>, TICKET_TIME_ENTRIES_RESPONSE_SOURCE),
            200,
            undefined,
            apiRequest,
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get ticket materials
   */
  getMaterials() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketReadAllowed(apiRequest, ticketId, knex);
          const materials = await this.ticketService.getTicketMaterials(ticketId, apiRequest.context!);
          const projectedMaterials = reprojectUnderDecision(ticketGate, materials, TICKET_MATERIAL_SOURCE);

          return createSuccessResponse(projectedMaterials, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add a material to a ticket
   */
  addMaterial() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        const validatedData = await this.validateData(apiRequest, createTicketMaterialSchema);

        // runWithApiKeyContext (not bare runWithTenant): the delivered asset for a serialized product is
        // created after commit by the createAsset server action, which resolves its caller via getCurrentUser().
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const material = await this.ticketService.addTicketMaterial(ticketId, validatedData, apiRequest.context!);

          const projection = reprojectUnderDecision(ticketGate, material, TICKET_MATERIAL_SOURCE);

          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Add comment to ticket
   */
  addComment() {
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'update');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update ticket');
          }

          // Validate data
          let validatedData;
          try {
            const body = await req.json();
            validatedData = createTicketCommentSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const comment = await this.ticketService.addComment(
            ticketId,
            validatedData,
            apiRequest.context!
          );

          const projection = reprojectUnderDecision(ticketGate, comment, TICKET_COMMENT_SOURCE);

          return createSuccessResponse(projection, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Cancel a scheduled comment before it publishes
   */
  cancelScheduledComment() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);

          const url = new URL(apiRequest.url || req.url);
          const segments = url.pathname.split('/');
          const commentsIndex = segments.indexOf('comments');
          const commentId = commentsIndex >= 0 ? segments[commentsIndex + 1] : undefined;
          if (!commentId || !uuidSchema.safeParse(commentId).success) {
            throw new ValidationError('Validation failed', [
              { path: ['commentId'], message: 'comment ID must be a valid UUID' },
            ]);
          }

          const result = await this.ticketService.cancelScheduledComment(ticketId, commentId, apiRequest.context!);
          const projection = reprojectUnderDecision(ticketGate, result, TICKET_COMMENT_SOURCE);
          return createSuccessResponse(projection, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update a comment on a ticket
   */
  updateComment() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiKey = req.headers.get('x-api-key');
        if (!apiKey) {
          throw new UnauthorizedError('API key required');
        }

        let tenantId = req.headers.get('x-tenant-id');
        let keyRecord;
        if (tenantId) {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
        } else {
          keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
          if (keyRecord) tenantId = keyRecord.tenant;
        }
        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }

        const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        return await runWithTenant(tenantId!, async () => {
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'update');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update ticket');
          }

          let validatedData;
          try {
            const body = await req.json();
            validatedData = updateTicketCommentSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          const ticketGate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          // Extract commentId from URL: /api/v1/tickets/{id}/comments/{commentId}
          const url = new URL(req.url);
          const segments = url.pathname.split('/').filter(Boolean);
          const commentId = segments[segments.length - 1];

          const comment = await this.ticketService.updateComment(
            ticketId,
            commentId,
            validatedData,
            apiRequest.context!
          );

          const projection = reprojectUnderDecision(ticketGate, comment, TICKET_COMMENT_SOURCE);

          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update ticket status
   */
  updateStatus() {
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'update');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update ticket');
          }

          // Validate data
          let validatedData;
          try {
            const body = await req.json();
            validatedData = updateTicketStatusSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          let gate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const updated = await this.ticketService.update(
            ticketId,
            validatedData,
            apiRequest.context!,
            {
              honorSuppliedClosure: true,
              authorize: this.buildTicketAuthorizeHook(apiRequest, 'update', (lockedGate) => { gate = lockedGate; }),
              authorizeBundleChildren: this.buildBundlePropagationAuthorizeHook(apiRequest),
            }
          );

          if (!updated) {
            throw new NotFoundError('Ticket not found');
          }

          const projection = reprojectUnderDecision(gate, updated, TICKET_RECORD_SOURCE);
          if (!projection) {
            throw new NotFoundError('Ticket not found');
          }
          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update ticket assignment
   */
  updateAssignment() {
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'ticket', 'update');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update ticket');
          }

          // Validate data
          let validatedData;
          try {
            const body = await req.json();
            validatedData = updateTicketAssignmentSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          let gate = await this.assertTicketMutationAllowed(apiRequest, ticketId, 'update', knex);
          const updated = await this.ticketService.update(
            ticketId,
            validatedData,
            apiRequest.context!,
            {
              authorize: this.buildTicketAuthorizeHook(apiRequest, 'update', (lockedGate) => { gate = lockedGate; }),
              authorizeBundleChildren: this.buildBundlePropagationAuthorizeHook(apiRequest),
            },
          );

          if (!updated) {
            throw new NotFoundError('Ticket not found');
          }

          const projection = reprojectUnderDecision(gate, updated, TICKET_RECORD_SOURCE);
          if (!projection) {
            throw new NotFoundError('Ticket not found');
          }
          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  update() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          let gate = await this.assertTicketMutationAllowed(apiRequest, id, 'update', knex);

          const data = this.options.updateSchema
            ? await this.validateData(apiRequest, this.options.updateSchema)
            : await apiRequest.json();

          const updated = await this.ticketService.update(id, data, apiRequest.context, {
            authorize: this.buildTicketAuthorizeHook(apiRequest, 'update', (lockedGate) => { gate = lockedGate; }),
            authorizeBundleChildren: this.buildBundlePropagationAuthorizeHook(apiRequest),
          });
          if (!updated) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }

          const projection = reprojectUnderDecision(gate, updated, TICKET_RECORD_SOURCE);
          if (!projection) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }
          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  delete() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithTenant(apiRequest.context!.tenant, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.delete || 'delete');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertTicketMutationAllowed(apiRequest, id, 'delete', knex);

          const resource = await this.service.getById(id, apiRequest.context);
          if (!resource) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }

          await this.service.delete(id, apiRequest.context);
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create ticket from asset
   */
  createFromAsset() {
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
        const apiRequest = req as AuthenticatedApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithTenant(tenantId!, async () => {
          // Check permissions: requires both ticket:create and asset:read RBAC
          const hasAccess = await hasApiContextPermission(
            apiAuthContext, 'ticket', 'create');
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot create ticket');
          }
          const canReadAsset = await hasApiContextPermission(
            apiAuthContext, 'asset', 'read');
          if (!canReadAsset) {
            throw new ForbiddenError('Permission denied: Cannot view assets');
          }

          // Validate data
          let validatedData;
          try {
            const body = await req.json();
            validatedData = createTicketFromAssetSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const ticket = await this.ticketService.createFromAsset(
            validatedData,
            apiRequest.context!
          );

          return createSuccessResponse(ticket, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // -------------------------------------------------------------------------
  // Ticket bundling
  // -------------------------------------------------------------------------

  /**
   * GET /api/v1/tickets/{id}/bundle - Get bundle membership for a ticket
   */
  getBundle() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'read');
          const ticketId = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          await this.assertTicketReadAllowed(apiRequest, ticketId, knex);
          const requestCache = new RequestLocalAuthorizationCache();
          const bundle = await this.ticketService.getBundle(apiRequest.context, ticketId);

          if ((bundle as unknown as Record<symbol, unknown>)[BUNDLE_VIEW_AUTHORIZED_MARK] === true) {
            return createSuccessResponse(bundle, 200, undefined, apiRequest);
          }

          // Fallback projection when getBundle is served by a test double or unprojected source.
          const projectMember = async (member: Record<string, any> | null) => {
            if (!member || typeof member.ticket_id !== 'string') return null;
            const authorizationRecord = await this.ticketService.getById(member.ticket_id, apiRequest.context);
            if (!authorizationRecord) return null;
            return projectApiResourceRead({
              knex,
              tenant: apiRequest.context.tenant,
              user: apiRequest.context.user,
              apiKeyId: apiRequest.context.apiKeyId,
              kind: 'ticket',
              record: member,
              recordContext: buildTicketRecordContext(authorizationRecord),
              requestCache,
            });
          };

          const master = await projectMember(bundle.master as Record<string, any> | null);
          const children = (await Promise.all(bundle.children.map(projectMember)))
            .filter((child): child is AuthorizedProjection<Record<string, any>> => child !== null);
          const seedIsMaster = Boolean(master && typeof master.ticket_id === 'string' && ticketId === master.ticket_id);
          const seedIsChild = children.some((child) => child.ticket_id === ticketId);
          if (!seedIsMaster && !seedIsChild) {
            throw new NotFoundError('Ticket not found');
          }
          const visibleMaster = master && typeof master.ticket_id === 'string' ? master : null;
          const sanitizedChildren = visibleMaster
            ? children
            : children.map((child) =>
                'master_ticket_id' in child ? { ...child, master_ticket_id: null } : child
              );
          const role: typeof bundle.role = seedIsMaster
            ? (sanitizedChildren.length > 0 ? 'master' : 'standalone')
            : 'child';

          return createSuccessResponse({
            ...bundle,
            role,
            master_ticket_id: visibleMaster ? visibleMaster.ticket_id : null,
            master: visibleMaster,
            children: sanitizedChildren,
            settings: visibleMaster && role !== 'standalone' ? bundle.settings : null,
          }, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * POST /api/v1/tickets/{id}/bundle - Create a bundle with {id} as master
   */
  bundleTickets() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const masterTicketId = await this.extractIdFromPath(apiRequest);
          const data = await this.validateData(apiRequest, createBundleSchema);
          const result = await this.ticketService.bundleTickets(apiRequest.context, {
            masterTicketId,
            childTicketIds: data.child_ticket_ids,
            mode: data.mode,
            onClosedMaster: data.on_closed_master,
          }, {
            authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest),
          });
          return createSuccessResponse(result, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * DELETE /api/v1/tickets/{id}/bundle - Unbundle the master {id}
   */
  unbundleMaster() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const masterTicketId = await this.extractIdFromPath(apiRequest);
          const result = await this.ticketService.unbundleMaster(
            apiRequest.context,
            { masterTicketId },
            { authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest) },
          );
          return createSuccessResponse(result, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * POST /api/v1/tickets/{id}/bundle/children - Add children to the bundle
   */
  addBundleChildren() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const masterTicketId = await this.extractIdFromPath(apiRequest);
          const data = await this.validateData(apiRequest, addBundleChildrenSchema);
          const result = await this.ticketService.addBundleChildren(apiRequest.context, {
            masterTicketId,
            childTicketIds: data.child_ticket_ids,
            onClosedMaster: data.on_closed_master,
          }, {
            authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest),
          });
          return createSuccessResponse(result, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * DELETE /api/v1/tickets/{id}/bundle/children/{childId} - Remove a child
   */
  removeBundleChild() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const masterTicketId = await this.extractIdFromPath(apiRequest);
          const segments = new URL(req.url).pathname.split('/');
          const childrenIndex = segments.indexOf('children');
          const childTicketId = childrenIndex >= 0 ? segments[childrenIndex + 1] : undefined;
          if (!childTicketId) {
            throw new ValidationError('Validation failed', [
              { path: ['childId'], message: 'child ticket ID is required' },
            ]);
          }
          const result = await this.ticketService.removeBundleChild(
            apiRequest.context,
            { masterTicketId, childTicketId },
            { authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest) },
          );
          return createSuccessResponse(result, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * POST /api/v1/tickets/{id}/bundle/promote - Promote a child to master
   */
  promoteBundleMaster() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const oldMasterTicketId = await this.extractIdFromPath(apiRequest);
          const data = await this.validateData(apiRequest, promoteBundleMasterSchema);
          const result = await this.ticketService.promoteBundleMaster(apiRequest.context, {
            oldMasterTicketId,
            newMasterTicketId: data.new_master_ticket_id,
          }, {
            authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest),
          });
          return createSuccessResponse(result, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * PUT /api/v1/tickets/{id}/bundle/settings - Update bundle settings
   */
  updateBundleSettings() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithTenant(apiRequest.context.tenant, async () => {
          await this.checkPermission(apiRequest, 'update');
          const masterTicketId = await this.extractIdFromPath(apiRequest);
          const data = await this.validateData(apiRequest, updateBundleSettingsSchema);
          const result = await this.ticketService.updateBundleSettings(apiRequest.context, {
            masterTicketId,
            mode: data.mode,
            reopenOnChildReply: data.reopen_on_child_reply,
            onClosedMaster: data.on_closed_master,
          }, {
            authorizeTickets: this.buildRestBundleUpdateGuard(apiRequest),
          });
          return createSuccessResponse(result, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Override extractIdFromPath to handle ticket-specific routes
   */
  protected async extractIdFromPath(req: AuthenticatedApiRequest): Promise<string> {
    const url = new URL(req.url);
    const pathParts = url.pathname.split('/');
    const ticketsIndex = pathParts.findIndex(part => part === 'tickets');
    
    // For routes like /tickets/{id}/comments or /tickets/{id}/status
    if (ticketsIndex !== -1 && pathParts[ticketsIndex + 1]) {
      return pathParts[ticketsIndex + 1];
    }
    
    return '';
  }
}
