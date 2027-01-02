/**
 * API Project Controller V2
 * Simplified version with proper API key authentication
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController } from './ApiBaseController';
import { ProjectService, type ProjectMutationResult } from '../services/ProjectService';
import { uuidSchema } from '../schemas/common';
import {
  createProjectSchema,
  updateProjectSchema,
  projectListQuerySchema,
  projectSearchSchema,
  projectExportQuerySchema,
  updateProjectTaskSchema,
  createProjectPhaseSchema,
  updateProjectPhaseSchema,
  createProjectTaskSchema,
  projectTaskListQuerySchema,
  createProjectMaterialSchema,
  createTaskChecklistItemSchema,
  updateTaskChecklistItemSchema,
  createTicketProjectLinkSchema,
  updateProjectTicketLinkSchema,
} from '../schemas/project';
import {
  addTicketLinkAction,
  deleteTaskTicketLinkAction,
  getTaskById,
  setTicketLinkBillingAction,
} from '@alga-psa/projects/actions/projectTaskActions';
import { getProjectPhase } from '@alga-psa/projects/actions/projectActions';
import {
  ApiKeyServiceForApi
} from '../../services/apiKeyServiceForApi';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { 
  getConnection 
} from '../../db/db';
import { 
  hasPermission 
} from '../../auth/rbac';
import { authorizeApiResource, isAuthorizedProjectionFieldReadable, projectApiResourceRead, projectApiResourceReads, reprojectUnderDecision, reprojectUnderDecisions, type AuthorizedProjection } from './authorizationKernel';
import {
  PROJECT_MATERIAL_SOURCE,
  PROJECT_PHASE_RECORD_SOURCE,
  PROJECT_RECORD_SOURCE,
  PROJECT_STATUS_MAPPING_SOURCE,
  PROJECT_TASK_CHECKLIST_ITEM_SOURCE,
  PROJECT_TASK_RECORD_SOURCE,
  PROJECT_TICKET_RESPONSE_SOURCE,
  TICKET_PROJECT_LINK_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import { buildProjectedPage } from '@alga-psa/authorization/pagination';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { buildProjectRecordContext } from './recordContexts';
import { ApiRequest, AuthenticatedApiRequest, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError, buildAuthenticatedApiContext, createPaginatedResponse, createServerActionErrorResponse, createSuccessResponse, handleApiError, isServerActionErrorResult } from '../middleware/apiMiddleware';
import { ZodError } from 'zod';
import type { Knex } from 'knex';

const CHECKLIST_BODY_ALIASES = { item_text: 'item_name', is_completed: 'completed' };

/** The parsed fields the caller actually sent: a write guard must not refuse a schema default. */
function sentFields(body: unknown, parsed: object, aliases: Record<string, string> = {}): string[] {
  const sent = new Set(Object.keys(body && typeof body === 'object' ? body : {}).map((key) => aliases[key] ?? key));
  return Object.keys(parsed).filter((key) => sent.has(key));
}

export class ApiProjectController extends ApiBaseController {
  private projectService: ProjectService;

  constructor() {
    const projectService = new ProjectService();
    
    super(projectService, {
      resource: 'project',
      createSchema: createProjectSchema,
      updateSchema: updateProjectSchema,
      querySchema: projectListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read'
      }
    });
    
    this.projectService = projectService;
  }

  /**
   * Loads a project and returns its redacted projection. A denied OR suppressed project answers 404 (never 403: that
   * would confirm the record exists). The row-independent RBAC 403 is raised earlier by checkPermission/hasPermission.
   */
  protected async assertProjectReadAllowed(
    apiRequest: AuthenticatedApiRequest,
    projectId: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const project = await this.projectService.getById(projectId, apiRequest.context);
    if (!project) {
      throw new NotFoundError('Project not found');
    }

    const projection = await projectApiResourceRead({
      knex: resolvedKnex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'project',
      record: project as Record<string, any>,
    });

    if (!projection) {
      throw new NotFoundError('Project not found');
    }

    return projection;
  }

  /** Gate every target before the bulk write, then serialize each result under its retained decision. */
  private async mutateAuthorizedProjects(
    apiRequest: AuthenticatedApiRequest,
    projectIds: string[],
    mutate: (ids: string[]) => Promise<ProjectMutationResult[]>,
    knex: Awaited<ReturnType<typeof getConnection>>,
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (!Array.isArray(projectIds) || projectIds.some(id => !uuidSchema.safeParse(id).success)) {
      throw new ValidationError('projectIds must be an array of project UUIDs');
    }
    const normalizedIds = projectIds.map(id => id.toLowerCase());
    const ids = [...new Set(normalizedIds)];
    const projections = await Promise.all(ids.map(id => this.assertProjectReadAllowed(apiRequest, id, knex)));
    const gates = new Map(ids.map((id, index) => [id, projections[index]]));
    const results = await mutate(normalizedIds);
    return results.map(result => {
      const id = result.project.project_id?.toLowerCase();
      return this.projectMutationResponse(id ? gates.get(id) : undefined, result);
    });
  }

  private projectMutationResponse(gate: AuthorizedProjection | undefined, result: ProjectMutationResult) {
    if (!gate || result.decisions.length === 0) throw new NotFoundError('Project not found');
    const projection = reprojectUnderDecisions([gate, ...result.decisions], result.project, PROJECT_RECORD_SOURCE);
    if (!projection) throw new NotFoundError('Project not found');
    return projection;
  }

  private async filterAuthorizedProjects(
    apiRequest: AuthenticatedApiRequest,
    projects: Record<string, any>[],
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    if (projects.length === 0) {
      return [];
    }

    return projectApiResourceReads({
      knex: knex ?? await getConnection(apiRequest.context.tenant),
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'project',
      records: projects,
    });
  }

  private async listAllAuthorizedProjects(
    apiRequest: AuthenticatedApiRequest,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const authorizedProjects: AuthorizedProjection<Record<string, any>>[] = [];
    const pageSize = 100;
    let page = 1;

    for (;;) {
      const result = await this.projectService.list({ page, limit: pageSize }, apiRequest.context);
      if (!Array.isArray(result.data) || result.data.length === 0) {
        break;
      }

      authorizedProjects.push(
        ...(await this.filterAuthorizedProjects(apiRequest, result.data as Record<string, any>[], resolvedKnex))
      );

      if (page * pageSize >= result.total || result.data.length < pageSize) {
        break;
      }

      page += 1;
    }

    return authorizedProjects;
  }

  private async buildProjectStatsFromAuthorizedRows(
    apiRequest: AuthenticatedApiRequest,
    authorizedProjects: AuthorizedProjection<Record<string, any>>[],
    knex?: Awaited<ReturnType<typeof getConnection>>
  ) {
    // Retained row policies decide whether an aggregate may expose its source dimension at all.
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const canReadAt = (index: number, field: string) =>
      isAuthorizedProjectionFieldReadable(authorizedProjects[index], field, PROJECT_RECORD_SOURCE);
    const canReadAny = (field: string) => authorizedProjects.some((_, index) => canReadAt(index, field));
    const canReadPairAny = (first: string, second: string) => authorizedProjects.some((_, index) =>
      canReadAt(index, first) && canReadAt(index, second));
    const statusAggregatesReadable = canReadAny('status_name');
    const overdueAggregateReadable = canReadPairAny('status_name', 'end_date');
    const completedMonthAggregateReadable = canReadPairAny('status_name', 'updated_at');
    const budgetAggregateReadable = canReadAny('budgeted_hours');
    const createdMonthAggregateReadable = canReadAny('created_at');
    const statusIds = Array.from(new Set(authorizedProjects.flatMap((project, index) =>
      canReadAt(index, 'status_name') && project.status ? [project.status] : [])));

    const statuses = statusIds.length > 0
      ? await tenantDb(resolvedKnex, apiRequest.context.tenant).table('statuses')
          .whereIn('status_id', statusIds)
          .select('status_id', 'name')
      : [];

    const statusNameById = new Map<string, string>(
      (statuses as any[]).map((row) => [String(row.status_id), String(row.name)] as [string, string])
    );
    const clientIds = Array.from(new Set(
      authorizedProjects
        .map((project) => project.client_id)
        .filter((clientId): clientId is string => typeof clientId === 'string' && clientId.length > 0),
    ));
    const clients = clientIds.length > 0
      ? await tenantDb(resolvedKnex, apiRequest.context.tenant).table('clients')
          .where('tenant', apiRequest.context.tenant)
          .whereIn('client_id', clientIds)
          .select('client_id', 'client_name')
      : [];
    const clientNameById = new Map<string, string>(
      (clients as any[])
        .filter((row) => typeof row.client_id === 'string' && typeof row.client_name === 'string')
        .map((row) => [row.client_id, row.client_name] as [string, string]),
    );
    // Enrichment is projected under each row's original decision before any aggregate reads it.
    const projects = authorizedProjects.flatMap((project) => {
      const enriched = reprojectUnderDecision<Record<string, any>>(project, {
        ...project,
        client_name: typeof project.client_id === 'string'
          ? clientNameById.get(project.client_id) ?? null
          : null,
        status_name: statusNameById.get(project.status) ?? project.status ?? 'unknown',
      }, PROJECT_RECORD_SOURCE);
      return enriched ? [enriched] : [];
    });
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const projectsByStatus = projects.reduce((acc: Record<string, number>, project, index) => {
      if (!canReadAt(index, 'status_name') || typeof project.status_name !== 'string') return acc;
      const statusName = project.status_name;
      acc[statusName] = (acc[statusName] ?? 0) + 1;
      return acc;
    }, {});

    const clientCounts = new Map<string, { count: number; clientName: string | null }>();
    for (const project of projects) {
      if (!project.client_id) {
        continue;
      }
      const existing = clientCounts.get(project.client_id);
      if (existing) {
        existing.count += 1;
        // A name may only come from a project projection where it remains readable.
        if (existing.clientName === null && typeof project.client_name === 'string') {
          existing.clientName = project.client_name;
        }
      } else {
        clientCounts.set(project.client_id, {
          count: 1,
          clientName: typeof project.client_name === 'string' ? project.client_name : null,
        });
      }
    }

    const topClientsByProjectCount = Array.from(clientCounts.values())
      .map(({ clientName, count }) => ({
        client_name: clientName,
        project_count: count,
      }))
      .sort((left, right) => right.project_count - left.project_count)
      .slice(0, 10);

    const stats: Record<string, unknown> = {
      total_projects: projects.length,
    };
    if (statusAggregatesReadable) {
      Object.assign(stats, {
        active_projects: projects.filter((project, index) => canReadAt(index, 'status_name') && project.status_name === 'Active').length,
        completed_projects: projects.filter((project, index) => canReadAt(index, 'status_name') && project.status_name === 'Completed').length,
        on_hold_projects: projects.filter((project, index) => canReadAt(index, 'status_name') && project.status_name === 'On Hold').length,
        cancelled_projects: projects.filter((project, index) => canReadAt(index, 'status_name') && project.status_name === 'Cancelled').length,
        projects_by_status: projectsByStatus,
      });
    }
    if (overdueAggregateReadable) {
      stats.overdue_projects = projects.filter((project, index) => {
        if (!canReadAt(index, 'status_name') || !canReadAt(index, 'end_date')) return false;
        if (!project.end_date || project.status_name === null) return false;
        return new Date(project.end_date) < new Date() && project.status_name !== 'Completed';
      }).length;
    }
    if (budgetAggregateReadable) {
      stats.total_budgeted_hours = projects.reduce(
        (sum, project, index) => sum + (canReadAt(index, 'budgeted_hours') ? Number(project.budgeted_hours ?? 0) : 0),
        0,
      );
    }
    if (createdMonthAggregateReadable) {
      stats.projects_created_this_month = projects.filter(
        (project, index) => canReadAt(index, 'created_at') && project.created_at && new Date(project.created_at) >= monthStart,
      ).length;
    }
    if (completedMonthAggregateReadable) {
      stats.projects_completed_this_month = projects.filter(
        (project, index) =>
          canReadAt(index, 'status_name') && canReadAt(index, 'updated_at') &&
          project.status_name === 'Completed' &&
          project.updated_at &&
          new Date(project.updated_at) >= monthStart,
      ).length;
    }
    stats.top_clients_by_project_count = topClientsByProjectCount;
    return stats;
  }

  private convertProjectsToCsv(projects: AuthorizedProjection<Record<string, any>>[]): string {
    if (projects.length === 0) {
      return '';
    }

    // Redactions can differ per row, so the header set is the union of the projected rows' keys.
    const headers = Array.from(new Set(projects.flatMap((project) => Object.keys(project))));
    const rows = projects.map((project) =>
      headers
        .map((header) => {
          const value = project[header];
          if (typeof value === 'string' && (value.includes(',') || value.includes('"'))) {
            return `"${value.replace(/"/g, '""')}"`;
          }
          return value ?? '';
        })
        .join(',')
    );

    return [headers.join(','), ...rows].join('\n');
  }

  private async resolveProjectIdForPhase(
    phaseId: string,
    tenant: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<string> {
    const resolvedKnex = knex ?? await getConnection(tenant);
    const phase = await tenantDb(resolvedKnex, tenant).table('project_phases')
      .where({ phase_id: phaseId })
      .first<{ project_id: string }>('project_id');

    if (!phase?.project_id) {
      throw new NotFoundError('Project phase not found');
    }

    return phase.project_id;
  }

  private async resolveProjectIdForTask(
    taskId: string,
    tenant: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<string> {
    const resolvedKnex = knex ?? await getConnection(tenant);
    const db = tenantDb(resolvedKnex, tenant);
    const taskQuery = db.table('project_tasks as pt')
      .where({ 'pt.task_id': taskId });
    db.tenantJoin(taskQuery, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
    const task = await taskQuery.first<{ project_id: string }>('pp.project_id as project_id');

    if (!task?.project_id) {
      throw new NotFoundError('Task not found');
    }

    return task.project_id;
  }

  private async assertPhaseProjectAllowed(
    apiRequest: AuthenticatedApiRequest,
    phaseId: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const projectId = await this.resolveProjectIdForPhase(phaseId, apiRequest.context.tenant, resolvedKnex);
    return this.assertProjectReadAllowed(apiRequest, projectId, resolvedKnex);
  }

  protected async assertTaskProjectAllowed(
    apiRequest: AuthenticatedApiRequest,
    taskId: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const projectId = await this.resolveProjectIdForTask(taskId, apiRequest.context.tenant, resolvedKnex);
    return this.assertProjectReadAllowed(apiRequest, projectId, resolvedKnex);
  }

  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context!, async () => {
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

          const filters: any = { ...validatedQuery };
          delete filters.page;
          delete filters.limit;
          delete filters.sort;
          delete filters.order;

          const knex = await getConnection(apiRequest.context.tenant);
          const authorizedPage = await buildProjectedPage<Record<string, any>, AuthorizedProjection<Record<string, any>>>({
            page,
            limit,
            fetchPage: (sourcePage, sourceLimit) =>
              this.projectService.list(
                { page: sourcePage, limit: sourceLimit, filters, sort, order },
                apiRequest.context,
                filters
              ),
            projectRecord: (project) =>
              projectApiResourceRead({
                knex,
                tenant: apiRequest.context.tenant,
                user: apiRequest.context.user,
                apiKeyId: apiRequest.context.apiKeyId,
                kind: 'project',
                record: project,
              }),
            scanLimit: 100,
          });

          return createPaginatedResponse(
            authorizedPage.data,
            authorizedPage.total,
            page,
            limit,
            { sort, order, filters },
            apiRequest,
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

        return await runWithApiContext(apiRequest.context!, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const id = await this.extractIdFromPath(apiRequest);
          const project = await this.assertProjectReadAllowed(apiRequest, id);

          return createSuccessResponse(project, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Strip internal-only fields from task objects before sending via API.
   * description_rich_text is an internal storage detail — the API only
   * exposes the markdown `description`.
   */
  private stripInternalTaskFields<T extends { description_rich_text?: unknown }>(task: T): Omit<T, 'description_rich_text'> {
    const { description_rich_text, ...rest } = task;
    return rest as Omit<T, 'description_rich_text'>;
  }

  /**
   * Search projects
   */
  search() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Check permissions
        await this.checkPermission(apiRequest, 'read');

        // Run within tenant context
        return await runWithApiContext(apiRequest.context!, async () => {

          // Validate query
          let validatedQuery;
          try {
            const url = new URL(req.url);
            const query: Record<string, any> = {};
            url.searchParams.forEach((value, key) => {
              query[key] = value;
            });
            validatedQuery = projectSearchSchema.parse(query);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Query validation failed', error.issues);
            }
            throw error;
          }

          const knex = await getConnection(apiRequest.context!.tenant);
          const result = await this.projectService.searchProjects(
            validatedQuery,
            apiRequest.context!
          );
          const authorizedResult = await this.filterAuthorizedProjects(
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
   * Get project statistics
   */
  stats() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Check permissions
        await this.checkPermission(apiRequest, 'read');

        // Run within tenant context
        return await runWithApiContext(apiRequest.context!, async () => {

          const knex = await getConnection(apiRequest.context!.tenant);
          const authorizedProjects = await this.listAllAuthorizedProjects(apiRequest, knex);
          const stats = await this.buildProjectStatsFromAuthorizedRows(apiRequest, authorizedProjects, knex);

          return createSuccessResponse(stats);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Export projects
   */
  export() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        // Authenticate
        const apiRequest = await this.authenticate(req);
        
        // Check permissions
        await this.checkPermission(apiRequest, 'read');

        // Run within tenant context
        return await runWithApiContext(apiRequest.context!, async () => {

          // Validate query
          let validatedQuery;
          try {
            const url = new URL(req.url);
            const query: Record<string, any> = {};
            url.searchParams.forEach((value, key) => {
              query[key] = value;
            });
            validatedQuery = projectExportQuerySchema.parse(query);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Query validation failed', error.issues);
            }
            throw error;
          }

          const { format = 'csv', ...filters } = validatedQuery;
          
          const knex = await getConnection(apiRequest.context!.tenant);
          const exportedProjects = await this.projectService.exportProjects(
            filters,
            'json',
            apiRequest.context!
          );
          const authorizedData = await this.filterAuthorizedProjects(
            apiRequest,
            exportedProjects as Record<string, any>[],
            knex,
          );

          if (format === 'csv') {
            return new NextResponse(this.convertProjectsToCsv(authorizedData), {
              headers: {
                'Content-Type': 'text/csv',
                'Content-Disposition': 'attachment; filename="projects.csv"'
              }
            });
          }

          return createSuccessResponse(authorizedData);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get project tasks
   */
  getTasks() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract project ID from path
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const projectId = pathParts[projectsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          const tasks = await this.projectService.getProjectTasks(
            projectId,
            apiRequest.context!,
            this.validateQuery(apiRequest as AuthenticatedApiRequest, projectTaskListQuerySchema),
          );

          const projectedTasks = reprojectUnderDecision(
            projectGate,
            tasks.map(task => this.stripInternalTaskFields(task)),
            PROJECT_TASK_RECORD_SOURCE,
          );
          return createSuccessResponse(projectedTasks);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get project task status mappings
   */
  getTaskStatusMappings() {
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
          if (keyRecord) {
            tenantId = keyRecord.tenant;
          }
        }

        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }

        const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;

        const apiRequest = req as ApiRequest;
        apiRequest.context = {
          userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
          tenant: keyRecord.tenant,
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const projectId = pathParts[projectsIndex + 1];

        return await runWithApiContext(apiAuthContext, async () => {
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          const mappings = await this.projectService.getProjectTaskStatusMappings(
            projectId,
            apiRequest.context!
          );

          return createSuccessResponse(reprojectUnderDecision(projectGate, mappings, PROJECT_STATUS_MAPPING_SOURCE));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get project tickets
   */
  getTickets() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract project ID from path
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const projectId = pathParts[projectsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectProjection = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          // Get pagination params
          const page = parseInt(url.searchParams.get('page') || '1');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '25'), 100);

          const authorizedPage = await buildProjectedPage<Record<string, any>, AuthorizedProjection<Record<string, any>>>({
            page,
            limit,
            fetchPage: (sourcePage, sourceLimit) =>
              this.projectService.getProjectTickets(
                projectId,
                { page: sourcePage, limit: sourceLimit },
                apiRequest.context!
              ),
            projectRecord: async (ticket) => {
              const ticketProjection = await projectApiResourceRead({
                knex,
                tenant: tenantId!,
                user,
                apiKeyId: keyRecord.api_key_id,
                kind: 'ticket',
                record: ticket,
              });
              if (!ticketProjection) return null;
              return reprojectUnderDecisions(
                [projectProjection, ticketProjection],
                ticket,
                PROJECT_TICKET_RESPONSE_SOURCE,
              );
            },
            scanLimit: 100,
          });
          
          return createPaginatedResponse(
            authorizedPage.data,
            authorizedPage.total,
            page,
            limit
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * The ticket named by `/tickets/{id}/...`, gated for read. The ticket itself is
   * never serialized on these routes, so a denied OR suppressed ticket answers
   * 404 and the retained decision is reprojected onto every link row.
   */
  private async assertLinkedTicketReadAllowed(
    req: NextRequest,
    apiRequest: AuthenticatedApiRequest,
    knex: Awaited<ReturnType<typeof getConnection>>,
  ): Promise<{ ticketId: string; ticketProjection: AuthorizedProjection<Record<string, any>> }> {
    const { tenant, user } = apiRequest.context;
    const pathParts = new URL(req.url).pathname.split('/');
    const parsedId = uuidSchema.safeParse(pathParts[pathParts.indexOf('tickets') + 1]);
    if (!parsedId.success) {
      throw new ValidationError('Invalid ticket ID format');
    }
    const ticketId = parsedId.data;

    const ticket = await tenantDb(knex, tenant).table('tickets').where({ ticket_id: ticketId }).first();
    if (!ticket) {
      throw new NotFoundError('Ticket not found');
    }
    const ticketProjection = await projectApiResourceRead({
      knex,
      tenant,
      user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'ticket',
      record: ticket as Record<string, any>,
    });
    if (ticketProjection === null) {
      throw new NotFoundError('Ticket not found');
    }

    return { ticketId, ticketProjection };
  }

  /**
   * The ticket's links in the one response shape every project-link route answers
   * with. Each joined project is authorized once and every link is reprojected
   * under the retained ticket and project decisions; links on projects the caller
   * cannot read are left out.
   */
  private async readTicketProjectLinks(
    apiRequest: AuthenticatedApiRequest,
    ticketId: string,
    ticketProjection: AuthorizedProjection<Record<string, any>>,
    knex: Awaited<ReturnType<typeof getConnection>>,
  ): Promise<AuthorizedProjection<Record<string, any>>[]> {
    const links = await this.projectService.getTicketProjectLinks(ticketId, apiRequest.context);
    const projects = [...new Map(links.map((l) => [l.project_id, {
      project_id: l.project_id,
      project_name: l.project_name,
      project_number: l.project_number,
      assigned_to: l.project_assigned_to,
      client_id: l.project_client_id,
      status: l.project_status,
      is_closed: l.project_is_closed,
    }])).values()];
    // Authorize each joined project once; every link below is reprojected under that retained decision.
    const readable = new Map(
      (await this.filterAuthorizedProjects(apiRequest, projects, knex)).map((p) => [p.project_id, p] as const)
    );

    return links.flatMap((link) => {
      const project = readable.get(link.project_id);
      if (!project) return [];

      // This row flattens link, project, phase, task and status fields.
      // Pick the response contract explicitly, then apply the retained
      // ticket and project decisions through each source descriptor before serialization.
      const response = {
        link_id: link.link_id,
        project_id: link.project_id,
        project_name: link.project_name,
        project_number: link.project_number,
        phase_id: link.phase_id,
        phase_name: link.phase_name,
        task_id: link.task_id,
        task_name: link.task_name,
        project_status_mapping_id: link.project_status_mapping_id,
        status_name: link.status_name,
        is_closed: link.is_closed,
        task_updated_at: link.task_updated_at,
        bill_under_project: link.bill_under_project,
        // The requested flag and what it actually comes to, which differ when the
        // project belongs to another client or the ticket is linked into two.
        bills_as_project_time: link.bills_as_project_time,
        created_at: link.created_at,
      };
      const projection = reprojectUnderDecisions([ticketProjection, project], response, TICKET_PROJECT_LINK_SOURCE);
      return projection ? [projection] : [];
    });
  }

  /**
   * One link of the ticket, in the GET item shape. The link-and-ticket pairing is
   * checked here because the UI's link actions key only on `linkId`: a link that
   * belongs to a different ticket is a 404 on this path, never a cross-ticket write.
   */
  private async readTicketProjectLink(
    apiRequest: AuthenticatedApiRequest,
    ticketId: string,
    ticketProjection: AuthorizedProjection<Record<string, any>>,
    linkId: string,
    knex: Awaited<ReturnType<typeof getConnection>>,
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const link = (await this.readTicketProjectLinks(apiRequest, ticketId, ticketProjection, knex))
      .find((candidate) => candidate.link_id === linkId);
    if (!link) {
      throw new NotFoundError('Project link not found on this ticket');
    }
    return link;
  }

  /** `{linkId}` from `/tickets/{id}/project-links/{linkId}`. */
  private extractProjectLinkId(req: NextRequest): string {
    const pathParts = new URL(req.url).pathname.split('/');
    const parsed = uuidSchema.safeParse(pathParts[pathParts.indexOf('project-links') + 1]);
    if (!parsed.success) {
      throw new ValidationError('Invalid project link ID format');
    }
    return parsed.data;
  }

  /**
   * The project and phase a new link hangs off. The task resolves its own phase
   * and project through the read actions (so an unreadable task is a 404, never
   * a confirmation); a body that also names a phase must name the task's own.
   */
  private async resolveProjectLinkTarget(body: {
    task_id: string;
    phase_id?: string;
  }): Promise<NextResponse | { projectId: string; phaseId: string; taskId: string }> {
    const taskId = body.task_id;

    const task = await getTaskById(taskId);
    if (isServerActionErrorResult(task)) {
      return createServerActionErrorResponse(task);
    }
    if (!task) {
      throw new NotFoundError('Task not found');
    }
    if (body.phase_id && body.phase_id !== task.phase_id) {
      throw new ValidationError('Validation failed', [
        { path: ['phase_id'], message: 'phase_id is not the phase of task_id' },
      ]);
    }
    const phaseId = task.phase_id;

    // A denial here must not distinguish an unreadable phase from a missing one.
    const phase = await getProjectPhase(phaseId).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes('Permission denied')) return null;
      throw error;
    });
    if (!phase) {
      throw new NotFoundError('Project phase not found');
    }

    return { projectId: phase.project_id, phaseId, taskId };
  }

  /**
   * The project tasks a ticket is linked to, with each task's status:
   * GET /api/v1/tickets/{id}/project-links. Needs read on the ticket and on
   * each linked project; links to projects the caller can't read are left out.
   */
  getTicketProjectLinks() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          const knex = await getConnection(apiRequest.context.tenant);
          await this.checkPermission(apiRequest, 'read');
          if (!(await hasApiContextPermission(
          apiRequest.context, 'ticket', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const { ticketId, ticketProjection } = await this.assertLinkedTicketReadAllowed(req, apiRequest, knex);
          const data = await this.readTicketProjectLinks(apiRequest, ticketId, ticketProjection, knex);
          return createSuccessResponse(data, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** Creation passes what was sent, so a schema default is never refused as a hidden field. */
  create() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, 'create');
          const body = await req.clone().json().catch(() => ({}));
          const data = await this.validateData(apiRequest, createProjectSchema);
          try {
            const { project, decisions } = await this.projectService.createWithDecisions(data, apiRequest.context, sentFields(body, data));
            // The row is stored either way; a caller who may not read it is told only that it was created.
            const created = decisions.length > 0 ? reprojectUnderDecisions(decisions, project, PROJECT_RECORD_SOURCE) : null;
            return createSuccessResponse(created ?? {}, 201, undefined, apiRequest);
          } catch (error) {
            if (error instanceof Error && error.message.includes('already exists')) {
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
   * Link a ticket to a project task: POST /api/v1/tickets/{id}/project-links.
   * Runs the UI's own `addTicketLinkAction` under the API-key identity, so the
   * authorization (project:update, read on the ticket, a mutation decision on the
   * link's and the task's project), the duplicate rule and the billing default
   * are one rule set shared by REST, MCP and the web app. No event is published:
   * the UI publishes none either, and billing attribution is read from the
   * project_ticket_links row at invoice time.
   */
  createTicketProjectLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          const knex = await getConnection(apiRequest.context.tenant);
          await this.checkPermission(apiRequest, 'update');
          if (!(await hasApiContextPermission(
          apiRequest.context, 'ticket', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const { ticketId, ticketProjection } = await this.assertLinkedTicketReadAllowed(req, apiRequest, knex);
          const body = await this.validateData(apiRequest, createTicketProjectLinkSchema);
          const target = await this.resolveProjectLinkTarget(body);
          if (target instanceof NextResponse) {
            return target;
          }
          const { projectId, phaseId, taskId } = target;
          // The created link is answered through the read path below, which omits
          // links on projects the caller's record-level decision hides. Take that
          // decision first: otherwise a caller the mutation decision admits but
          // the read decision narrows out would have the row written and still be
          // told it was not found (and a retry would then answer 409).
          await this.assertProjectReadAllowed(apiRequest, projectId, knex);

          const created = await addTicketLinkAction(
            projectId, taskId, ticketId, phaseId, body.bill_under_project,
          ).catch((error: unknown) => {
            // The model's duplicate guard throws rather than returning an action
            // error, and "already linked" is a conflict, not a bad request.
            if (error instanceof Error && error.message.startsWith('This ticket is already linked')) {
              throw new ConflictError(error.message);
            }
            throw error;
          });
          if (isServerActionErrorResult(created)) {
            return createServerActionErrorResponse(created);
          }

          // A caller whose rules hide the link's identity gets no row back; the link is committed either way.
          const link = created.link_id
            ? await this.readTicketProjectLink(apiRequest, ticketId, ticketProjection, created.link_id, knex)
            : {};
          return createSuccessResponse(link, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Change whether a link's time bills as project work:
   * PATCH /api/v1/tickets/{id}/project-links/{linkId}.
   */
  updateTicketProjectLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          const knex = await getConnection(apiRequest.context.tenant);
          await this.checkPermission(apiRequest, 'update');
          if (!(await hasApiContextPermission(
          apiRequest.context, 'ticket', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const { ticketId, ticketProjection } = await this.assertLinkedTicketReadAllowed(req, apiRequest, knex);
          const linkId = this.extractProjectLinkId(req);
          await this.readTicketProjectLink(apiRequest, ticketId, ticketProjection, linkId, knex);
          const body = await this.validateData(apiRequest, updateProjectTicketLinkSchema);

          const result = await setTicketLinkBillingAction(linkId, body.bill_under_project);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }

          const link = await this.readTicketProjectLink(apiRequest, ticketId, ticketProjection, linkId, knex);
          return createSuccessResponse(link, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Unlink a ticket from a project task:
   * DELETE /api/v1/tickets/{id}/project-links/{linkId}. Deletes the link row
   * only; neither the ticket nor the task is touched.
   */
  deleteTicketProjectLink() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          const knex = await getConnection(apiRequest.context.tenant);
          await this.checkPermission(apiRequest, 'update');
          if (!(await hasApiContextPermission(
          apiRequest.context, 'ticket', 'read', knex))) {
            throw new ForbiddenError('Permission denied: Cannot read ticket');
          }

          const { ticketId, ticketProjection } = await this.assertLinkedTicketReadAllowed(req, apiRequest, knex);
          const linkId = this.extractProjectLinkId(req);
          await this.readTicketProjectLink(apiRequest, ticketId, ticketProjection, linkId, knex);

          const result = await deleteTaskTicketLinkAction(linkId);
          if (isServerActionErrorResult(result)) {
            return createServerActionErrorResponse(result);
          }

          return createSuccessResponse({ link_id: linkId, deleted: true }, 200, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Bulk update projects
   */
  bulkUpdate() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          // Parse body
          const data = await req.json();
          const { projectIds, updates } = data;
          const results = await this.mutateAuthorizedProjects(
            apiRequest as AuthenticatedApiRequest, projectIds,
            ids => this.projectService.bulkUpdateProjects(ids, updates, apiRequest.context!), knex,
          );

          return createSuccessResponse(results);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Bulk assign projects
   */
  bulkAssign() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          // Parse body
          const data = await req.json();
          const { projectIds, assignments } = data;
          const results = await this.mutateAuthorizedProjects(
            apiRequest as AuthenticatedApiRequest, projectIds,
            ids => this.projectService.bulkAssign(ids, assignments, apiRequest.context!), knex,
          );

          return createSuccessResponse(results);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Bulk status update
   */
  bulkStatusUpdate() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          // Parse body
          const data = await req.json();
          const { projectIds, status } = data;
          const results = await this.mutateAuthorizedProjects(
            apiRequest as AuthenticatedApiRequest, projectIds,
            ids => this.projectService.bulkStatusUpdate(ids, status, apiRequest.context!), knex,
          );

          return createSuccessResponse(results);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List project phases
   */
  listPhases() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract project ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const projectId = pathParts[projectsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          const phases = await this.projectService.listPhases(
            projectId,
            apiRequest.context!
          );

          return createSuccessResponse(reprojectUnderDecision(projectGate, phases, PROJECT_PHASE_RECORD_SOURCE));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create project phase
   */
  createPhase() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract project ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const projectId = pathParts[projectsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          const projectGate = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          // Parse and validate body
          const body = await req.clone().json().catch(() => ({}));
          const data = await this.validateData(apiRequest as AuthenticatedApiRequest, createProjectPhaseSchema);

          const { record: phase, decisions } = await this.projectService.createPhaseWithDecisions(
            projectId,
            data,
            apiRequest.context!,
            sentFields(body, data),
          );

          return createSuccessResponse(reprojectUnderDecisions([projectGate, ...decisions], phase, PROJECT_PHASE_RECORD_SOURCE), 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update project phase
   */
  updatePhase() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract IDs from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const phaseId = pathParts[pathParts.length - 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          const projectGate = await this.assertPhaseProjectAllowed(apiRequest as AuthenticatedApiRequest, phaseId, knex);

          // Parse body
          const data = updateProjectPhaseSchema.omit({ wbs_code: true }).parse(await req.json());

          const { record: phase, decisions } = await this.projectService.updatePhaseWithDecisions(
            phaseId,
            data,
            apiRequest.context!
          );

          if (!phase) {
            throw new NotFoundError('Phase not found');
          }

          return createSuccessResponse(reprojectUnderDecisions([projectGate, ...decisions], phase, PROJECT_PHASE_RECORD_SOURCE));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete project phase
   */
  deletePhase() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract phase ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const phaseId = pathParts[pathParts.length - 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'delete', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot delete project');
          }

          await this.assertPhaseProjectAllowed(apiRequest as AuthenticatedApiRequest, phaseId, knex);

          await this.projectService.deletePhase(
            phaseId,
            apiRequest.context!
          );

          return createSuccessResponse(null, 204);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * List phase tasks
   */
  listPhaseTasks() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract phase ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const phasesIndex = pathParts.findIndex(part => part === 'phases');
        const phaseId = pathParts[phasesIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertPhaseProjectAllowed(apiRequest as AuthenticatedApiRequest, phaseId, knex);

          const tasks = await this.projectService.listPhaseTasks(
            phaseId,
            apiRequest.context!,
            this.validateQuery(apiRequest as AuthenticatedApiRequest, projectTaskListQuerySchema),
          );

          const projectedTasks = reprojectUnderDecision(
            projectGate,
            tasks.map(task => this.stripInternalTaskFields(task)),
            PROJECT_TASK_RECORD_SOURCE,
          );
          return createSuccessResponse(projectedTasks);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create project phase task
   */
  createPhaseTask() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract IDs from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const projectsIndex = pathParts.findIndex(part => part === 'projects');
        const phasesIndex = pathParts.findIndex(part => part === 'phases');
        const projectId = pathParts[projectsIndex + 1];
        const phaseId = pathParts[phasesIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          const projectGate = await this.assertProjectReadAllowed(apiRequest as AuthenticatedApiRequest, projectId, knex);

          const phase = await tenantDb(knex, tenantId!).table('project_phases')
            .where({ phase_id: phaseId, project_id: projectId })
            .first('phase_id');

          if (!phase) {
            throw new NotFoundError('Project phase not found');
          }

          const body = await req.clone().json().catch(() => ({}));
          const data = await this.validateData(
            apiRequest as AuthenticatedApiRequest,
            createProjectTaskSchema,
          );

          const { record: task, decisions } = await this.projectService.createTaskWithDecisions(
            phaseId,
            data,
            apiRequest.context!,
            projectId,
            sentFields(body, data),
          );

          return createSuccessResponse(
            reprojectUnderDecisions([projectGate, ...decisions], this.stripInternalTaskFields(task), PROJECT_TASK_RECORD_SOURCE),
            201,
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get task details
   */
  getTask() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract task ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const taskId = pathParts[pathParts.length - 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertTaskProjectAllowed(apiRequest as AuthenticatedApiRequest, taskId, knex);

          const task = await this.projectService.getTaskById(
            taskId,
            apiRequest.context!
          );

          if (!task) {
            throw new NotFoundError('Task not found');
          }

          const projection = reprojectUnderDecision(
            projectGate,
            this.stripInternalTaskFields(task),
            PROJECT_TASK_RECORD_SOURCE,
          );
          if (!projection) throw new NotFoundError('Task not found');
          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Update task
   */
  updateTask() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract task ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const taskId = pathParts[pathParts.length - 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          const projectGate = await this.assertTaskProjectAllowed(apiRequest as AuthenticatedApiRequest, taskId, knex);

          // Parse and validate body — strips unrecognized fields like
          // description_rich_text so they can't be written via the API.
          const raw = await req.json();
          const data = updateProjectTaskSchema.parse(raw);

          // Clear stale editor content on Markdown replacement. The service
          // preserves rich content when the saved projection is unchanged.
          const updatePayload = data.description !== undefined
            ? { ...data, description_rich_text: null }
            : data;

          const { record: task, decisions } = await this.projectService.updateTaskWithDecisions(
            taskId,
            updatePayload,
            apiRequest.context!,
            // The cleared editor content is ours, not a field the caller sent.
            sentFields(raw, data),
          );

          if (!task) {
            throw new NotFoundError('Task not found');
          }

          const projection = reprojectUnderDecisions(
            [projectGate, ...decisions],
            this.stripInternalTaskFields(task),
            PROJECT_TASK_RECORD_SOURCE,
          );
          if (!projection) throw new NotFoundError('Task not found');
          return createSuccessResponse(projection);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete task
   */
  deleteTask() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract task ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const taskId = pathParts[pathParts.length - 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'delete', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot delete project');
          }

          await this.assertTaskProjectAllowed(apiRequest as AuthenticatedApiRequest, taskId, knex);

          await this.projectService.deleteTask(
            taskId,
            apiRequest.context!
          );

          return createSuccessResponse(null, 204);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get task checklist
   */
  getTaskChecklist() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract task ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const tasksIndex = pathParts.findIndex(part => part === 'tasks');
        const taskId = pathParts[tasksIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'read', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot read project');
          }

          const projectGate = await this.assertTaskProjectAllowed(apiRequest as AuthenticatedApiRequest, taskId, knex);

          if (!reprojectUnderDecision(projectGate, { task_id: taskId }, PROJECT_TASK_RECORD_SOURCE)) {
            throw new NotFoundError('Task not found');
          }

          const checklist = await this.projectService.getTaskChecklistItems(
            taskId,
            apiRequest.context!
          );

          return createSuccessResponse(reprojectUnderDecision(projectGate, checklist, PROJECT_TASK_CHECKLIST_ITEM_SOURCE));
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

        return await runWithApiContext(apiRequest.context!, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const id = (await this.extractIdFromPath(apiRequest)).toLowerCase();
          const knex = await getConnection(apiRequest.context!.tenant);
          const gate = await this.assertProjectReadAllowed(apiRequest, id, knex);

          const data = this.options.updateSchema
            ? await this.validateData(apiRequest, this.options.updateSchema)
            : await apiRequest.json();

          const updated = await this.projectService.updateWithDecisions(id, data, apiRequest.context);
          if (updated.project.project_id?.toLowerCase() !== id) throw new NotFoundError('Project not found');
          return createSuccessResponse(this.projectMutationResponse(gate, updated));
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

        return await runWithApiContext(apiRequest.context!, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.delete || 'delete');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context!.tenant);
          await this.assertProjectReadAllowed(apiRequest, id, knex);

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
   * Create checklist item
   */
  createChecklistItem() {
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
          user,
          apiKeyId: keyRecord.api_key_id,
        };

        await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);

        // Extract task ID from URL
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const tasksIndex = pathParts.findIndex(part => part === 'tasks');
        const taskId = pathParts[tasksIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiAuthContext, async () => {
          // Check permissions
          const knex = await getConnection(tenantId!);
          const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
          if (!hasAccess) {
            throw new ForbiddenError('Permission denied: Cannot update project');
          }

          const projectGate = await this.assertTaskProjectAllowed(apiRequest as AuthenticatedApiRequest, taskId, knex);

          // Parse body (accepts the legacy item_text / is_completed spellings too)
          let body: unknown;
          let data;
          try {
            body = await req.json();
            data = createTaskChecklistItemSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const { record: checklistItem, decisions } = await this.projectService.createChecklistItemWithDecisions(
            taskId,
            data,
            apiRequest.context!,
            sentFields(body, data, CHECKLIST_BODY_ALIASES),
          );

          return createSuccessResponse(reprojectUnderDecisions([projectGate, ...decisions], checklistItem, PROJECT_TASK_CHECKLIST_ITEM_SOURCE), 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }
  /** The `/tasks/{taskId}/checklist/{itemId}` segments of the request path. */
  private checklistPathIds(req: NextRequest): { taskId: string; checklistItemId: string } {
    const pathParts = new URL(req.url).pathname.split('/');
    const tasksIndex = pathParts.findIndex(part => part === 'tasks');
    const taskId = pathParts[tasksIndex + 1];
    const checklistItemId = pathParts[pathParts.indexOf('checklist', tasksIndex) + 1];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!taskId || !uuid.test(taskId)) throw new ValidationError('Invalid task ID format');
    if (!checklistItemId || !uuid.test(checklistItemId)) throw new ValidationError('Invalid checklist item ID format');
    return { taskId, checklistItemId };
  }

  /** Same auth and task-access checks as the checklist create route. */
  private async authenticateChecklistWrite(req: NextRequest): Promise<{ apiRequest: AuthenticatedApiRequest; knex: Knex }> {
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
      if (keyRecord) {
        tenantId = keyRecord.tenant;
      }
    }
    if (!keyRecord) {
      throw new UnauthorizedError('Invalid API key');
    }
    const apiAuthContext = await buildAuthenticatedApiContext(keyRecord, req);
    const user = apiAuthContext.user;
    const apiRequest = req as ApiRequest;
    apiRequest.context = {
      userId: apiAuthContext.userId,
          viaPrincipalUserId: apiAuthContext.viaPrincipalUserId ?? null,
      tenant: keyRecord.tenant,
      user,
      apiKeyId: keyRecord.api_key_id,
    };
    await this.assertProductApiAccess(apiRequest as AuthenticatedApiRequest);
    const knex = await getConnection(tenantId!);
    const hasAccess = await hasApiContextPermission(
          apiAuthContext, 'project', 'update', knex);
    if (!hasAccess) {
      throw new ForbiddenError('Permission denied: Cannot update project');
    }
    return { apiRequest: apiRequest as AuthenticatedApiRequest, knex };
  }

  /**
   * Update checklist item (e.g. tick it done)
   */
  updateChecklistItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const { taskId, checklistItemId } = this.checklistPathIds(req);
        const { apiRequest, knex } = await this.authenticateChecklistWrite(req);

        return await runWithApiContext(apiRequest.context, async () => {
          const projectGate = await this.assertTaskProjectAllowed(apiRequest, taskId, knex);

          let body: unknown;
          let data;
          try {
            body = await req.json();
            data = updateTaskChecklistItemSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const { record: item, decisions } = await this.projectService.updateChecklistItemWithDecisions(
            taskId, checklistItemId, data, apiRequest.context!, sentFields(body, data, CHECKLIST_BODY_ALIASES),
          );
          return createSuccessResponse(reprojectUnderDecisions([projectGate, ...decisions], item, PROJECT_TASK_CHECKLIST_ITEM_SOURCE));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete checklist item
   */
  deleteChecklistItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const { taskId, checklistItemId } = this.checklistPathIds(req);
        const { apiRequest, knex } = await this.authenticateChecklistWrite(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.assertTaskProjectAllowed(apiRequest, taskId, knex);
          await this.projectService.deleteChecklistItem(taskId, checklistItemId, apiRequest.context!);
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** The project and (for the delete route) material ids in /projects/{id}/materials[/{materialId}]. */
  private materialPathIds(req: NextRequest): { projectId: string; materialId: string | null } {
    const pathParts = new URL(req.url).pathname.split('/');
    const projectsIndex = pathParts.findIndex(part => part === 'projects');
    const projectId = pathParts[projectsIndex + 1];
    const materialId = pathParts[projectsIndex + 3] ?? null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!projectId || !uuid.test(projectId)) throw new ValidationError('Invalid project ID format');
    if (materialId !== null && !uuid.test(materialId)) throw new ValidationError('Invalid material ID format');
    return { projectId, materialId };
  }

  private async authorizeProjectMaterials(
    apiRequest: AuthenticatedApiRequest,
    trx: Knex.Transaction,
    projectId: string,
    action: 'read' | 'update',
    notFoundMessage = 'Project not found',
  ) {
    const { tenant, user, apiKeyId } = apiRequest.context;
    const query = tenantDb(trx, tenant).table('projects').where({ project_id: projectId });
    if (action === 'update') query.forUpdate();
    const project = await query.first();
    if (!project) throw new NotFoundError(notFoundMessage);
    const projection = await projectApiResourceRead({ knex: trx, tenant, user, apiKeyId, kind: 'project', record: project });
    if (!projection) throw new NotFoundError(notFoundMessage);
    try {
      await assertResourceOperationOpen(trx, { tenant, user, resourceType: 'project', operation: 'project_materials' }, 'projects');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Permission denied')) throw error;
      throw new ForbiddenError(error.message);
    }
    if (action === 'update' && !await authorizeApiResource({
      knex: trx, tenant, user, apiKeyId, resource: 'project', action,
      recordContext: buildProjectRecordContext(project),
    })) {
      throw new ForbiddenError('Permission denied: Cannot update project');
    }
    return projection;
  }

  /**
   * List project materials (project:read). Mirrors listProjectMaterials: a seat technician is closed out of
   * project_materials, and the project must pass record-level read authorization (404 otherwise).
   */
  getMaterials() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context!, async () => {
          if (!isMspPrincipalUserType(apiRequest.context.user.user_type)) throw new ForbiddenError('MSP material access required');
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          const { projectId } = this.materialPathIds(req);
          const knex = await getConnection(apiRequest.context!.tenant);
          return withTransaction(knex, async (trx) => {
            const projectGate = await this.authorizeProjectMaterials(apiRequest, trx, projectId, 'read');
            const materials = await this.projectService.getProjectMaterials(projectId, { ...apiRequest.context, db: trx });
            return createSuccessResponse(reprojectUnderDecision(projectGate, materials, PROJECT_MATERIAL_SOURCE), 200, undefined, apiRequest);
          });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** Add a project material (project:update). Body is validated after the permission and project gates. */
  addMaterial() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        // runWithApiKeyContext (not bare runWithTenant): the delivered asset for a serialized product is created after
        // commit by the createAsset server action, which resolves its caller via getCurrentUser().
        return await this.runWithApiKeyContext(apiRequest, async () => {
          if (!isMspPrincipalUserType(apiRequest.context.user.user_type)) throw new ForbiddenError('MSP material access required');
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const { projectId } = this.materialPathIds(req);
          let projectGate!: AuthorizedProjection<Record<string, any>>;
          const { warnings, ...material } = await this.projectService.addProjectMaterial(projectId, async (trx) => {
            projectGate = await this.authorizeProjectMaterials(apiRequest, trx, projectId, 'update');
            return this.validateData(apiRequest, createProjectMaterialSchema);
          }, apiRequest.context);
          const projection = reprojectUnderDecision(projectGate, material, PROJECT_MATERIAL_SOURCE);
          if (!projection) throw new NotFoundError('Project not found');
          // Warnings are not record data, so they are attached after reprojection rather than passed through redaction.
          return createSuccessResponse(warnings?.length ? { ...projection, warnings } : projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** Delete a project material and restore its stock (project:update). 404 unless it belongs to {id}. */
  deleteMaterial() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context!, async () => {
          if (!isMspPrincipalUserType(apiRequest.context.user.user_type)) throw new ForbiddenError('MSP material access required');
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const { projectId, materialId } = this.materialPathIds(req);
          if (!materialId) throw new ValidationError('Invalid material ID format');
          const knex = await getConnection(apiRequest.context!.tenant);
          await withTransaction(knex, async (trx) => {
            const material = await tenantDb(trx, apiRequest.context.tenant).table('project_materials')
              .where({ project_material_id: materialId, project_id: projectId }).first('project_id');
            const notFoundMessage = 'Project material not found';
            if (!material) throw new NotFoundError(notFoundMessage);
            await this.authorizeProjectMaterials(apiRequest, trx, material.project_id, 'update', notFoundMessage);
            await this.projectService.deleteProjectMaterial(material.project_id, materialId, { ...apiRequest.context, db: trx });
          });
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

}
