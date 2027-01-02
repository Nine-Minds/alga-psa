import { associateCopiedTaskDescriptionImages, TaskDescriptionImageError } from '@shared/lib/taskDescriptionUploadSession';
import { z } from 'zod';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
/**
 * Project API Service
 * Handles all project-related database operations for the REST API
 */

import { billableTicketProjectsQuery } from '@alga-psa/shared/billingClients/ticketProjectAttribution';
import { Knex } from 'knex';
import {
  addMaterial,
  deleteMaterial,
  InsufficientStockError,
  insufficientStockMessageFrom,
  listMaterials,
  MaterialValidationError,
  releaseStagingForTask,
} from '@alga-psa/inventory/lib';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb, withTransaction, registerAfterCommit, withViaPrincipal } from '@alga-psa/db';
import { 
  IProject, 
  IProjectPhase, 
  IProjectStatusMapping,
  IProjectTask, 
  ITaskChecklistItem,
  IProjectTicketLink,
  ProjectStatus
} from 'server/src/interfaces/project.interfaces';
import { isClientUserType, isMspPrincipalUserType, type IUser, type IProjectMaterial, type ProjectServiceSource } from '@alga-psa/types';
import {
  effectiveServiceIdSql,
  effectiveServiceNameSql,
  effectiveServiceSourceSql,
} from '@alga-psa/core';
import {
  CreateProjectData,
  UpdateProjectData,
  ProjectFilterData,
  CreateProjectPhaseData,
  CreateProjectMaterialData,
  UpdateProjectPhaseData,
  CreateProjectTaskData,
  UpdateProjectTaskData,
  CreateTaskChecklistItemData,
  UpdateTaskChecklistItemData,
  ProjectSearchData,
  ProjectExportQuery
} from '../schemas/project';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import { apiResourceActionRedactions, authorizedProjectionRedactions, createPredicateGuard, projectApiResourceAction, projectApiResourceRead, reprojectUnderDecision, type AuthorizedProjection, type PredicateGuard } from '../controllers/authorizationKernel';
import { buildProjectRecordContext } from '../controllers/recordContexts';
import { PROJECT_PHASE_RECORD_SOURCE, PROJECT_RECORD_SOURCE, PROJECT_TASK_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { assertRecordCreateAllowed, isResolverGovernedUser } from '@alga-psa/authorization/recordCreateAuthorization';
import { projectUpdateAuthorizationCandidate } from '@alga-psa/authorization/projectReadAuthorization';
import { persistExternalLinksForOwner, queueExternalLinkEvent, type ExternalLinkActor } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import { updateProjectSchema } from '../schemas/project';
import { ProjectModel } from '@alga-psa/projects/models';
import { assertProjectChecklistWritable, assertProjectChildFieldsWritable, assertProjectFieldsWritable } from '@alga-psa/projects/lib/projectReadProjection';
import { assertProjectCreateFieldsAllowed } from '@alga-psa/projects/lib/projectReadAuthorization';
import { resolveProjectDeletionScope } from '@alga-psa/projects/lib/projectDeletionScope';
import { lockProjects, sortedIds } from '@alga-psa/projects/lib/projectLocks';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { projectKanbanHiddenStatusesKey } from '@alga-psa/projects/lib/kanbanPreferences';
import { publishEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { OrderingService } from 'server/src/lib/services/orderingService';
import { SharedNumberingService } from '@shared/services/numberingService';
import { projectInsertWithCompletion, projectUpdateWithCompletion } from '@alga-psa/shared/lib/projects/projectCompletion';
import {
  addProjectTaskChecklistItems,
  createProjectTask,
  deleteProjectTaskChecklistItem,
  deleteProjectTasks,
  ProjectTaskWriteError,
  updateProjectTask,
  updateProjectTaskChecklistItem,
  type NewProjectTask,
  type ProjectTaskPatch,
} from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import {
  buildProjectCreatedPayload,
  buildProjectStatusChangedPayload,
  buildProjectUpdatedPayload,
  buildProjectAssignedPayload,
} from '@alga-psa/workflow-streams';

type ExternalLinkFilters = Pick<ProjectFilterData, 'external_system' | 'external_id' | 'external_realm'>;

type InternalUpdateProjectTaskData = UpdateProjectTaskData & {
  description_rich_text?: string | null;
};

/** One project task a ticket is linked to, as GET /tickets/{id}/project-links lists it. */
export interface TicketProjectLink {
  link_id: string;
  project_id: string;
  project_name: string;
  project_number: string | null;
  phase_id: string;
  phase_name: string | null;
  task_id: string;
  task_name: string | null;
  project_status_mapping_id: string | null;
  /** The task's status: custom mapping name, then project status, then standard. */
  status_name: string | null;
  is_closed: boolean;
  task_updated_at: Date | null;
  bill_under_project: boolean;
  /**
   * Whether this link actually carries the ticket's uninvoiced time, which the
   * flag alone does not decide: the billing resolver also drops a link into
   * another client's project and refuses a ticket flagged into more than one
   * project. Same derivation as the ticket page's badge.
   */
  bills_as_project_time: boolean;
  created_at: Date;
  /** For record-level project authorization; not returned to API callers. */
  project_assigned_to: string | null;
  project_client_id: string | null;
  project_status: string | null;
  project_is_closed: boolean;
}

/** Hierarchy and `service_catalog` aliases used by `getTaskById`'s service fallback. */
const TASK_SERVICE_ALIASES = { task: 'project_tasks', phase: 'project_phases', project: 'projects' };
const TASK_SERVICE_CATALOG_ALIASES = { task: 'task_service', phase: 'phase_service', project: 'project_service' };

function scopedTable<Row extends object = Record<string, any>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table<Row>(tableExpression) as Knex.QueryBuilder<any, any>;
}

/** rate is a bigint column (the driver returns a string); the REST contract documents integer minor units. */
function normalizeProjectMaterial<T extends { rate?: unknown }>(material: T): T {
  return { ...material, rate: Number(material.rate) };
}

/** The shared write core's refusals as REST errors. */
async function withRestTaskErrors<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ProjectTaskWriteError) {
      if (error.code === 'has_time_entries') throw new ConflictError(error.message);
      if (error.code === 'status_not_in_phase') throw new ValidationError(error.message);
      if (error.code === 'checklist_item_not_found') throw new NotFoundError(error.message);
      throw new NotFoundError(error.code === 'phase_not_found' ? 'Project phase not found' : 'Project task not found');
    }
    throw error;
  }
}

/** The fields a write names. Callers whose schema adds defaults or internal values pass what was sent instead. */
function definedFields(data: object): string[] {
  return Object.entries(data).filter(([, value]) => value !== undefined).map(([field]) => field);
}

/**
 * Refuses a write naming a field that the decisions admitting it hide, matched as the server actions match it.
 * No decisions means a background caller, which owns its own authorization boundary.
 */
function assertSubmittedFieldsWritable(
  decisions: AuthorizedProjection[],
  resource: 'projects' | 'project_phases' | 'project_tasks' | 'task_checklist_items',
  fields: readonly string[],
): void {
  const redactedFields = [...new Set(decisions.flatMap(authorizedProjectionRedactions))];
  asForbidden(() => {
    if (resource === 'projects') assertProjectFieldsWritable(redactedFields, fields);
    else assertProjectChildFieldsWritable(redactedFields, resource, fields);
  });
}

/** A write guard's refusal as a REST 403. Anything else is a fault and propagates. */
function asForbidden(guard: () => void): void {
  try {
    guard();
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Permission denied')) throw error;
    throw new ForbiddenError(error.message);
  }
}

export interface ProjectMutationResult {
  project: IProject;
  decisions: AuthorizedProjection[];
}

interface ChildMutationResult<T> {
  record: T;
  decisions: AuthorizedProjection[];
}

export class ProjectService extends BaseService<IProject> {
  /** REST mutations decide on the owning project inside the write transaction. */
  private async assertProjectActionAllowed(
    trx: Knex.Transaction,
    context: ServiceContext,
    project: Record<string, any>,
    action: 'update' | 'delete',
  ) {
    // Background service callers already own their authorization boundary.
    if (!context.user && !context.apiKeyId) return;
    const principal = { knex: trx, tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId };
    const readable = await projectApiResourceRead({ ...principal, kind: 'project', record: project });
    if (!readable) throw new NotFoundError('Project not found');
    const writable = await projectApiResourceAction({
      ...principal, resource: 'project', action, recordContext: buildProjectRecordContext(project),
      projectionSource: PROJECT_RECORD_SOURCE, record: project,
    });
    if (!writable) throw new ForbiddenError(`Permission denied: Cannot ${action} project`);
    return { readable, writable };
  }

  /**
   * A deletion that takes stored checklist rows with it is a checklist write, so decisions that hide the checklist
   * refuse it. With no rows stored there is nothing to protect.
   */
  private async assertDeletedChecklistsWritable(
    trx: Knex.Transaction, tenant: string, taskIds: readonly string[], redactedFields: readonly string[],
  ) {
    if (redactedFields.length === 0 || taskIds.length === 0) return;
    const stored = await scopedTable(trx, tenant, 'task_checklist_items')
      .whereIn('task_id', taskIds).first('checklist_item_id');
    if (stored) asForbidden(() => assertProjectChecklistWritable(redactedFields));
  }

  private async assertProjectIdAction(trx: Knex.Transaction, context: ServiceContext, projectId: string, action: 'update' | 'delete') {
    const project = await tenantDb(trx, context.tenant).table('projects')
      .where({ project_id: projectId }).forUpdate().first();
    if (!project) throw new NotFoundError('Project not found');
    return this.assertProjectActionAllowed(trx, context, project, action);
  }

  private async assertPhaseProjectActionAllowed(
    trx: Knex.Transaction, context: ServiceContext, phaseId: string, expectedProjectId?: string,
  ) {
    const db = tenantDb(trx, context.tenant);
    const owner = expectedProjectId ?? (await db.table('project_phases')
      .where({ phase_id: phaseId }).first('project_id'))?.project_id;
    if (!owner) throw new NotFoundError('Project phase not found');

    // The project serializes structure and child writes. Recheck the parent
    // under the child lock in case ownership changed while we waited.
    const gate = await this.assertProjectIdAction(trx, context, owner, 'update');
    const phase = await db.table('project_phases')
      .where({ phase_id: phaseId, project_id: owner }).forUpdate().first('phase_id', 'project_id');
    if (!phase || (gate && !reprojectUnderDecision(gate.readable, phase, PROJECT_PHASE_RECORD_SOURCE))) {
      throw new NotFoundError('Project phase not found');
    }
    return gate;
  }

  private async assertTaskProjectActionAllowed(trx: Knex.Transaction, context: ServiceContext, taskId: string) {
    const db = tenantDb(trx, context.tenant);
    const current = await db.table('project_tasks').where({ task_id: taskId }).first('phase_id');
    if (!current) throw new NotFoundError('Task not found');
    const gate = await this.assertPhaseProjectActionAllowed(trx, context, current.phase_id);
    const task = await db.table('project_tasks')
      .where({ task_id: taskId, phase_id: current.phase_id }).forUpdate().first('task_id', 'phase_id');
    if (!task || (gate && !reprojectUnderDecision(gate.readable, task, PROJECT_TASK_RECORD_SOURCE))) {
      throw new NotFoundError('Task not found');
    }
    return gate;
  }

  private async associateTaskDescriptionImages(
    trx: Knex.Transaction, context: ServiceContext, task: IProjectTask, previous?: IProjectTask,
  ): Promise<void> {
    const loaded = await tenantDb(trx, context.tenant).table('users')
      .where({ user_id: context.userId }).first<IUser>();
    // Subject resolution reads apiKeyId from the actor for document rules and
    // destination association rules. Verified transport identity takes priority.
    const actor = loaded ? { ...loaded, user_id: context.userId, tenant: context.tenant, apiKeyId: context.apiKeyId } : undefined;
    try {
      await associateCopiedTaskDescriptionImages(trx, context.tenant, actor, task.task_id, task, 'task', previous, {
        hasPermission: (resource, action) => hasApiContextPermission({ ...context, user: actor }, resource, action, trx),
        identify: async () => context.apiKeyId
          ? { kind: 'api_key', tenant: context.tenant, userId: context.userId, apiKeyId: context.apiKeyId }
          : resolveMeetingDocumentBrowserActor(actor!, context.tenant),
      });
    } catch (error) {
      if (error instanceof TaskDescriptionImageError) {
        if (error.kind === 'forbidden') throw new ForbiddenError(error.message);
        throw new ValidationError(error.message);
      }
      throw error;
    }
  }

  constructor() {
    super({
      tableName: 'projects',
      primaryKey: 'project_id',
      tenantColumn: 'tenant',
      searchableFields: ['project_name', 'project_number', 'description'],
      defaultSort: 'created_at',
      defaultOrder: 'desc',
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      }
    });
  }

  /**
   * Range keys the projects list accepts. `created_*`/`updated_*` come from the
   * base map (created_at/updated_at); the start/end windows map to the project
   * date columns. Any other `_from`/`_to` key is rejected by `applyRangeFilters`.
   */
  protected rangeFilterColumns(): Record<string, string> {
    return {
      ...super.rangeFilterColumns(),
      start_date_from: `${this.tableName}.start_date`,
      start_date_to: `${this.tableName}.start_date`,
      end_date_from: `${this.tableName}.end_date`,
      end_date_to: `${this.tableName}.end_date`,
    };
  }

  /** Same rule as the link endpoints: MSP principals only, and not when their policy hides links. */
  private async canUseExternalLinks(knex: Knex, context: ServiceContext, guard: PredicateGuard): Promise<boolean> {
    return isMspPrincipalUserType(context.user?.user_type)
      && guard.readable({ column: 'external_entity_links.external_id', field: 'external_links.external_id' })
      && !(await isResolverGovernedUser(knex, { tenant: context.tenant, user: context.user }));
  }

  /** Keeps the records with a link that matches every given filter; one EXISTS, so they all apply to the same link. */
  private async applyExternalLinkFilter(
    query: Knex.QueryBuilder<any, any>,
    owner: { table: 'projects'; key: 'project_id'; entityType: 'project' } | { table: 'project_tasks'; key: 'task_id'; entityType: 'project_task' },
    filters: ExternalLinkFilters | undefined,
    knex: Knex,
    context: ServiceContext,
    guard?: PredicateGuard,
  ): Promise<void> {
    const match = Object.entries({
      system: filters?.external_system, external_id: filters?.external_id, realm: filters?.external_realm,
    }).filter(([, value]) => value);
    if (match.length === 0) return;
    if (!(await this.canUseExternalLinks(knex, context, guard ?? await createPredicateGuard(knex, context, 'project')))) {
      query.whereRaw('1 = 0');
      return;
    }
    const link = tenantDb(knex, context.tenant).subquery('external_entity_links as eel')
      .select('*')
      .whereRaw(`eel.tenant = ${owner.table}.tenant`)
      .whereRaw(`eel.${owner.key} = ${owner.table}.${owner.key}`)
      .andWhere('eel.entity_type', owner.entityType);
    for (const [column, value] of match) link.andWhere(`eel.${column}`, value);
    query.whereExists(link);
  }

  async list(options: ListOptions, context: ServiceContext, filters?: ProjectFilterData): Promise<ListResult<IProject>> {
      const knex = await this.getDbForContext(context);
      const query = scopedTable<IProject>(knex, context.tenant, this.tableName);

      // Every predicate below goes through the policy guard: a filter or search over a column the caller's
      // redactions hide matches nothing, so it cannot confirm a hidden value.
      // LEVERAGE: pattern filter-key-to-response-field — each `if (filters.x) guard.filter(query, col, ...)` repeats the
      // key->column->field mapping that TicketService keeps as a table; a shared filter-spec layer would remove it.
      const guard = await createPredicateGuard(knex, context, 'project');
      const col = (name: string) => `${this.tableName}.${name}`;
      if (filters) {
        // All declared ranges use the same policy guard as scalar predicates, including the cloned count query.
        this.applyRangeFilters(query, filters, undefined, (q, column, operator, value) => {
          guard.filter(q, column, (builder, readableColumn) => {
            if (operator === '>=') builder.where(readableColumn, '>=', value as any);
            else builder.where(readableColumn, '<=', value as any);
          });
        });
        if (filters.project_name) {
          guard.filter(query, col('project_name'), (q, c) => { q.where(c, 'ilike', `%${filters.project_name}%`); });
        }
        // Case-insensitive substring, the same semantics as the tickets API's ticket_number filter.
        if (filters.project_number) {
          guard.filter(query, col('project_number'), (q, c) => { q.where(c, 'ilike', `%${filters.project_number}%`); });
        }
        if (filters.client_id) {
          guard.filter(query, col('client_id'), (q, c) => { q.where(c, filters.client_id); });
        }
        if (filters.status) {
          guard.filter(query, col('status'), (q, c) => { q.where(c, filters.status); });
        }
        if (filters.is_inactive !== undefined) {
          guard.filter(query, col('is_inactive'), (q, c) => { q.where(c, filters.is_inactive); });
        }
        if (filters.assigned_to) {
          guard.filter(query, col('assigned_to'), (q, c) => { q.where(c, filters.assigned_to); });
        }
        if (filters.contact_name_id) {
          guard.filter(query, col('contact_name_id'), (q, c) => { q.where(c, filters.contact_name_id); });
        }
        if (filters.is_closed !== undefined) {
          guard.filter(query, col('is_closed'), (q, c) => { q.where(c, filters.is_closed); });
        }
        if (filters.has_assignment !== undefined) {
          guard.filter(query, col('assigned_to'), (q, c) => {
            if (filters.has_assignment) q.whereNotNull(c); else q.whereNull(c);
          });
        }
      }

      await this.applyExternalLinkFilter(
        query, { table: 'projects', key: 'project_id', entityType: 'project' }, filters, knex, context, guard,
      );

      if (filters?.search) {
        guard.search(query, [col('project_name'), col('project_number'), col('description')], String(filters.search));
      }

      // Get total count for pagination
      const countQuery = query.clone().clearSelect().clearOrder().count('* as count');
  
      // Apply sorting
      const sortField = options.sort || 'project_name';
      const sortOrder = options.order || 'asc';
      query.orderBy(`${this.tableName}.${sortField}`, sortOrder);
  
      // Apply pagination
      const page = options.page || 1;
      const limit = options.limit || 25;
      const offset = (page - 1) * limit;
      query.limit(limit).offset(offset);
  
      const [projects, [{ count }]] = await Promise.all([
        query,
        countQuery
      ]);
  
      return {
        data: projects,
        total: parseInt(count as string)
      };
    }


  async getById(id: string, context: ServiceContext): Promise<IProject | null> {
      const knex = await this.getDbForContext(context);
      const tableName = this.tableName;

      const db = tenantDb(knex, context.tenant);
      const projectQuery = db.table<IProject>(tableName);
      db.tenantJoin(projectQuery, 'clients', `${tableName}.client_id`, 'clients.client_id', {
        type: 'left',
        rootTenantColumn: `${tableName}.tenant`,
      });
      db.tenantJoin(projectQuery, 'contacts', `${tableName}.contact_name_id`, 'contacts.contact_name_id', {
        type: 'left',
        rootTenantColumn: `${tableName}.tenant`,
      });
      db.tenantJoin(projectQuery, 'users', `${tableName}.assigned_to`, 'users.user_id', {
        type: 'left',
        rootTenantColumn: `${tableName}.tenant`,
      });

      const project = await projectQuery
        .where({
          [`${tableName}.${this.primaryKey}`]: id
        })
        .select(
          `${tableName}.*`,
          'clients.client_name as client_name',
          'contacts.full_name as contact_name',
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as assigned_user_name`)
        )
        .first();
  
      return project || null;
    }


  async getWithDetails(id: string, context: ServiceContext): Promise<any | null> {
    const project = await this.getById(id, context);
    if (!project) return null;

    const [phases, statistics, client, contact, assignedUser] = await Promise.all([
      this.getPhases(id, context),
      this.getProjectStatistics(id, context),
      this.getProjectClient(project.client_id, context),
      project.contact_name_id ? this.getProjectContact(project.contact_name_id, context) : null,
      project.assigned_to ? this.getProjectAssignedUser(project.assigned_to, context) : null
    ]);

    return {
      ...project,
      client,
      contact,
      assigned_user: assignedUser,
      phases,
      statistics
    };
  }

  async createProject(
    data: CreateProjectData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<IProject> {
    const { project } = await this.createWithDecisions(data, context, submittedFields);
    return project;
  }

  /**
   * The stored row, for trusted callers, with the read decision on it for projecting a response. A caller who may
   * create but not read the row gets no decision. Background callers have no principal and no decision either.
   */
  async createWithDecisions(
    data: CreateProjectData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ProjectMutationResult> {
    const knex = await this.getDbForContext(context);
    
    return await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, context.tenant);
      if (context.user || context.apiKeyId) {
        await assertRecordCreateAllowed(trx, {
          tenant: context.tenant,
          user: context.user ?? { user_id: context.userId, apiKeyId: context.apiKeyId },
          resourceType: 'project',
          record: buildProjectRecordContext(data),
        }, 'project');
        // A wbs_code is always generated here, so one that was sent is not stored.
        await assertProjectCreateFieldsAllowed(
          trx,
          context.tenant,
          context.user ?? { user_id: context.userId },
          data,
          submittedFields.filter((field) => field !== 'wbs_code'),
          context.apiKeyId,
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message.startsWith('Permission denied')) throw new ForbiddenError(error.message);
          throw error;
        });
      }
      const projectNumber = data.project_number ?? await SharedNumberingService.getNextNumber('PROJECT', { knex: trx, tenant: context.tenant });

      // Generate WBS code
      const wbsCode = await ProjectModel.generateNextWbsCode(trx, context.tenant, '');
      
      // Get default status if not provided
      let status = data.status;
      if (!data.status) {
        try {
          const defaultStatus = await this.getDefaultProjectStatus({ ...context, db: trx });
          status = defaultStatus?.status_id;
        } catch (error) {
          // If status lookup fails, throw error since status is required
          console.error('Could not get default project status:', error);
          throw new ConflictError('Unable to determine project status. Please ensure project statuses are configured.');
        }
      } else if (!this.isUUID(data.status)) {
        // Convert status name to UUID
        status = await this.resolveStatusNameToId(data.status, { ...context, db: trx });
      }
      
      // Remove fields that don't belong in the database
      const { create_default_phase, tags, budgeted_hours, ...dataForInsert } = data;
      
      const projectData: any = {
        ...dataForInsert,
        wbs_code: wbsCode,
        project_number: projectNumber,
        status: status, // Status is required in the database
        tenant: context.tenant,
        created_at: new Date(),
        updated_at: new Date()
      };

      const [project] = await db.table(this.tableName)
        .insert(await projectInsertWithCompletion(trx, context.tenant, projectData))
        .returning('*');
      // Runs in this transaction so a project is never persisted without the
      // task-status mappings its board depends on.
      await this.setupDefaultStatusMappings(project.project_id, context, trx);

      // Create initial phase if needed
      if (data.create_default_phase) {
        const phaseWbsCode = await ProjectModel.generateNextWbsCode(trx, context.tenant, project.wbs_code);
        await db.table('project_phases').insert({
          phase_id: trx.raw('gen_random_uuid()'),
          project_id: project.project_id,
          phase_name: 'Initial Phase',
          description: 'Default project phase',
          start_date: project.start_date,
          end_date: project.end_date,
          status: 'active',
          order_number: 1,
          wbs_code: phaseWbsCode,
          tenant: context.tenant,
          created_at: new Date(),
          updated_at: new Date()
        });
      }

      const createdAt = new Date();
      registerAfterCommit(trx, async () => {
        await publishWorkflowEvent({
          eventType: 'PROJECT_CREATED',
          ctx: {
            tenantId: context.tenant,
            occurredAt: createdAt,
            actor: { actorType: 'USER', actorUserId: context.userId },
          },
          payload: buildProjectCreatedPayload({
            projectId: project.project_id,
            projectName: project.project_name,
            clientId: project.client_id,
            createdByUserId: context.userId,
            createdAt,
          }),
        });
      }, `PROJECT_CREATED tenant=${context.tenant} project=${project.project_id}`);
      const readable = (context.user || context.apiKeyId) ? await projectApiResourceRead({
        knex: trx,
        tenant: context.tenant,
        user: context.user ?? { user_id: context.userId },
        apiKeyId: context.apiKeyId,
        kind: 'project',
        record: project,
      }) : null;
      return { project, decisions: readable ? [readable] : [] };
    });
  }

  // Override for BaseService compatibility  
  async create(data: Partial<IProject>, context: ServiceContext): Promise<IProject>;
  async create(data: CreateProjectData, context: ServiceContext): Promise<IProject>;
  async create(data: CreateProjectData | Partial<IProject>, context: ServiceContext): Promise<IProject> {
    return this.createProject(data as CreateProjectData, context);
  }

  async update(id: string, data: UpdateProjectData, context: ServiceContext): Promise<IProject> {
    const { project } = await this.updateWithDecisions(id, data, context);
    return project;
  }

  async updateWithDecisions(id: string, data: UpdateProjectData, context: ServiceContext): Promise<ProjectMutationResult> {
      const knex = await this.getDbForContext(context);
      
      const result = await withTransaction(knex, async (trx) => {
        const db = tenantDb(trx, context.tenant);
        const beforeProject = await db.table(this.tableName)
          .where({ [this.primaryKey]: id })
          .forUpdate()
          .first();
        if (!beforeProject) {
          throw new NotFoundError('Project not found');
        }

        const decisions: AuthorizedProjection[] = [];
        const stored = await this.assertProjectActionAllowed(trx, context, beforeProject, 'update');
        if (stored) decisions.push(stored.readable, stored.writable);
        const candidate = projectUpdateAuthorizationCandidate(beforeProject, data);
        if (candidate) {
          try {
            const resulting = await this.assertProjectActionAllowed(trx, context, { ...beforeProject, ...candidate }, 'update');
            if (resulting) decisions.push(resulting.readable, resulting.writable);
          } catch (error) {
            if (error instanceof NotFoundError) throw new ForbiddenError('Permission denied: Cannot update project scope');
            throw error;
          }
        }
        assertSubmittedFieldsWritable(decisions, 'projects', definedFields(data));

        // Handle status name to UUID conversion if needed
        let statusId = data.status;
        if (data.status && !this.isUUID(data.status)) {
          statusId = await this.resolveStatusNameToId(data.status, { ...context, db: trx });
        }

        const updateData = {
          ...data,
          status: statusId,
          updated_at: new Date()
        };
  
        const [project] = await db.table(this.tableName)
          .where({ [this.primaryKey]: id })
          .update(await projectUpdateWithCompletion(trx, context.tenant, id, updateData))
          .returning('*');
  
        if (!project) {
          throw new NotFoundError('Project not found');
        }
        
        const mutation = { beforeProject, project, occurredAt: updateData.updated_at };
        registerAfterCommit(trx, async () => {
          const occurredAt = mutation.occurredAt instanceof Date ? mutation.occurredAt : new Date();
          const ctx = {
            tenantId: context.tenant,
            occurredAt,
            actor: { actorType: 'USER' as const, actorUserId: context.userId },
          };

          if (
            'assigned_to' in data &&
            mutation.beforeProject.assigned_to !== mutation.project.assigned_to &&
            mutation.project.assigned_to
          ) {
            await publishWorkflowEvent({
              eventType: 'PROJECT_ASSIGNED',
              ctx,
              payload: buildProjectAssignedPayload({
                projectId: id,
                assignedToId: mutation.project.assigned_to,
                assignedByUserId: context.userId,
                assignedAt: occurredAt,
              }),
            });
          }

          if ('status' in data && mutation.beforeProject.status !== mutation.project.status) {
            await publishWorkflowEvent({
              eventType: 'PROJECT_STATUS_CHANGED',
              ctx,
              payload: buildProjectStatusChangedPayload({
                projectId: id,
                previousStatus: mutation.beforeProject.status,
                newStatus: mutation.project.status,
                changedAt: occurredAt,
              }),
            });
          }

          await publishWorkflowEvent({
            eventType: 'PROJECT_UPDATED',
            ctx,
            payload: buildProjectUpdatedPayload({
              projectId: id,
              before: mutation.beforeProject as unknown as Record<string, unknown> & { project_id: string },
              after: mutation.project as unknown as Record<string, unknown> & { project_id: string },
              updatedFieldKeys: Object.keys(data),
              updatedAt: occurredAt,
            }),
          });
        }, `PROJECT_UPDATED tenant=${context.tenant} project=${id}`);
        return { project, decisions };
      });

      // Keep events based on the persisted UUID. Named API inputs retain their
      // response compatibility without changing the row used by subscribers.
      return {
        project: {
          ...result.project,
          ...(data.status && !this.isUUID(data.status) ? { status: data.status } : {}),
        },
        decisions: result.decisions,
      };
    }


  async delete(id: string, context: ServiceContext): Promise<void> {
    // IDs are compared and sorted against stored values, which are lowercase.
    const projectId = id.toLowerCase();
    const knex = await this.getDbForContext(context);
    // One transaction for authorization, locks, dependency validation and delete;
    // PROJECT_DELETED is published only if it commits.
    await withTransaction(knex, async (trx) => {
      // Unlocked, so a denied caller locks nothing.
      await this.assertProjectDeletable(trx, context, projectId);

      const result = await deleteEntityWithValidation('project', projectId, trx, context.tenant, async (deleteTrx, tenant) => {
        const db = tenantDb(deleteTrx, tenant);
        await db.table('tag_mappings').where({ tagged_type: 'project', tagged_id: projectId }).delete();
        await db.table('project_ticket_links').where({ project_id: projectId }).delete();
        await db.table('email_reply_tokens').where({ project_id: projectId }).delete();
        await db.table('user_preferences').where({ setting_name: projectKanbanHiddenStatusesKey(projectId) }).delete();
        await ProjectModel.delete(deleteTrx, tenant, projectId, { userId: context.userId });
        // Before dependency validation, so a refused caller receives no dependency details.
      }, (deleteTrx) => this.lockAndAuthorizeDeletion(deleteTrx, context, projectId));
      if (!result.deleted) {
        throw new ConflictError(result.message ?? 'Project has blocking dependencies', { dependencies: result.dependencies });
      }

      registerAfterCommit(trx, async () => {
        await publishEvent({
          eventType: 'PROJECT_DELETED',
          payload: { tenantId: context.tenant, projectId, userId: context.userId, timestamp: new Date().toISOString() },
        });
      }, `PROJECT_DELETED tenant=${context.tenant} project=${projectId}`);
    });
  }

  private async assertProjectDeletable(trx: Knex.Transaction, context: ServiceContext, projectId: string) {
    const project = await scopedTable(trx, context.tenant, this.tableName)
      .where({ [this.primaryKey]: projectId }).first();
    if (!project) throw new NotFoundError('Project not found');
    return { project, gate: await this.assertProjectActionAllowed(trx, context, project, 'delete') };
  }

  /**
   * Locks every project the deletion writes to in one sorted pass, then authorizes under those locks: the target
   * for delete and each other project for update of what is written there.
   */
  private async lockAndAuthorizeDeletion(trx: Knex.Transaction, context: ServiceContext, projectId: string) {
    const resolve = () => resolveProjectDeletionScope(trx, context.tenant, projectId);
    const { projectIds } = await resolve();
    await lockProjects(trx, context.tenant, projectIds);
    const locked = new Set(sortedIds(projectIds));
    const { project, gate } = await this.assertProjectDeletable(trx, context, projectId);

    const scope = await resolve();
    const affected = sortedIds(scope.projectIds);
    if (affected.some((id) => !locked.has(id))) {
      throw new ConflictError('Project dependencies changed while resolving deletion. Please try again.');
    }
    // Background service callers already own their authorization boundary.
    if (!context.user && !context.apiKeyId) return;

    // An update rule that hides the checklist holds here too, without requiring update access to delete.
    const redactedFields = [
      ...(gate ? [gate.readable, gate.writable].flatMap(authorizedProjectionRedactions) : []),
      ...await apiResourceActionRedactions({
        knex: trx, tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId,
        resource: 'project', action: 'update', recordContext: buildProjectRecordContext(project),
      }),
    ];
    await this.assertDeletedChecklistsWritable(trx, context.tenant, scope.taskIds, redactedFields);

    const others = affected.filter((id) => id !== projectId);
    for (const otherId of others) {
      await this.assertDeletionMayWrite(trx, context, otherId, [
        ...(scope.externalDependencyProjectIds.includes(otherId)
          ? [{ resource: 'project_task_dependencies', fields: Object.keys(await trx('project_task_dependencies').columnInfo()) }]
          : []),
        ...scope.effects.filter((effect) => effect.projectIds.includes(otherId)),
      ]);
    }
  }

  /** One refusal for every reason, so it does not say which other project is involved or why. */
  private async assertDeletionMayWrite(
    trx: Knex.Transaction, context: ServiceContext, projectId: string,
    writes: readonly { resource: string; fields: readonly string[] }[],
  ) {
    const refusal = () => new ForbiddenError('Permission denied: Cannot delete project data linked to another project');
    if (!await hasApiContextPermission(context, 'project', 'update', trx)) throw refusal();
    const project = await scopedTable(trx, context.tenant, this.tableName)
      .where({ [this.primaryKey]: projectId }).first();
    if (!project) throw refusal();
    try {
      const gate = await this.assertProjectActionAllowed(trx, context, project, 'update');
      const redactedFields = gate ? [gate.readable, gate.writable].flatMap(authorizedProjectionRedactions) : [];
      for (const { resource, fields } of writes) {
        asForbidden(() => assertProjectChildFieldsWritable(redactedFields, resource, fields, { cascade: true }));
      }
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ForbiddenError) throw refusal();
      throw error;
    }
  }

  // Project phases
  async getPhases(projectId: string, context: ServiceContext): Promise<IProjectPhase[]> {
      const knex = await this.getDbForContext(context);
      
      return scopedTable<IProjectPhase>(knex, context.tenant, 'project_phases')
        .where({ project_id: projectId })
        .orderBy([
          { column: 'order_key', order: 'asc' },
          { column: 'order_number', order: 'asc' }
        ]);
    }


  async createPhase(projectId: string, data: CreateProjectPhaseData, context: ServiceContext): Promise<IProjectPhase> {
    return (await this.createPhaseWithDecisions(projectId, data, context)).record;
  }

  async createPhaseWithDecisions(
    projectId: string, data: CreateProjectPhaseData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<IProjectPhase>> {
      const knex = await this.getDbForContext(context);
      
      return withTransaction(knex, async (trx) => {
        const gate = await this.assertProjectIdAction(trx, context, projectId, 'update');
        assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'project_phases', submittedFields);
        const project = await this.getById(projectId, { ...context, db: trx });
        if (!project) {
          throw new NotFoundError('Project not found');
        }
  
        const phases = await this.getPhases(projectId, { ...context, db: trx });
        const nextOrderNumber = phases.length + 1;
  
        // Generate WBS code
        const phaseNumbers = phases
          .map(phase => {
            const parts = phase.wbs_code.split('.');
            return parseInt(parts[parts.length - 1]);
          })
          .filter(num => !isNaN(num));
  
        const maxPhaseNumber = phaseNumbers.length > 0 ? Math.max(...phaseNumbers) : 0;
        const newWbsCode = `${project.wbs_code}.${maxPhaseNumber + 1}`;
  
        // Generate order key
        let orderKey: string;
        if (phases.length === 0) {
          orderKey = OrderingService.generateKeyForPosition(null, null);
        } else {
          const sortedPhases = [...phases].sort((a, b) => {
            if (a.order_key && b.order_key) {
              return a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0;
            }
            return 0;
          });
          const lastPhase = sortedPhases[sortedPhases.length - 1];
          orderKey = OrderingService.generateKeyForPosition(lastPhase.order_key || null, null);
        }
  
        const phaseData = {
          ...data,
          status: data.status ?? 'planning',
          project_id: projectId,
          order_number: nextOrderNumber,
          wbs_code: newWbsCode,
          order_key: orderKey,
          tenant: context.tenant,
          created_at: new Date(),
          updated_at: new Date()
        };
  
        const [phase] = await tenantDb(trx, context.tenant).table('project_phases')
          .insert(phaseData)
          .returning('*');
  
        return { record: phase, decisions: gate ? [gate.readable, gate.writable] : [] };
      });
    }


  async updatePhase(phaseId: string, data: UpdateProjectPhaseData, context: ServiceContext): Promise<IProjectPhase> {
    return (await this.updatePhaseWithDecisions(phaseId, data, context)).record;
  }

  async updatePhaseWithDecisions(
    phaseId: string, data: UpdateProjectPhaseData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<IProjectPhase>> {
      const knex = await this.getDbForContext(context);
      
      return withTransaction(knex, async (trx) => {
        const gate = await this.assertPhaseProjectActionAllowed(trx, context, phaseId);
        assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'project_phases', submittedFields);
        const updateData = {
          ...data,
          updated_at: new Date()
        };
  
        const [phase] = await scopedTable<IProjectPhase>(trx, context.tenant, 'project_phases')
          .where({ phase_id: phaseId })
          .update(updateData)
          .returning('*');
  
        if (!phase) {
          throw new NotFoundError('Project phase not found');
        }
  
        return { record: phase, decisions: gate ? [gate.readable, gate.writable] : [] };
      });
    }


  async deletePhase(phaseId: string, context: ServiceContext): Promise<void> {
      const knex = await this.getDbForContext(context);
      
      await withRestTaskErrors(() => withTransaction(knex, async (trx) => {
        const gate = await this.assertPhaseProjectActionAllowed(trx, context, phaseId);
        const phase = await scopedTable(trx, context.tenant, 'project_phases')
          .where({ phase_id: phaseId })
          .first('phase_id');
        if (!phase) {
          throw new NotFoundError('Project phase not found');
        }
        const decisions = gate ? [gate.readable, gate.writable] : [];
        const taskIds = await scopedTable(trx, context.tenant, 'project_tasks')
          .where({ phase_id: phaseId }).pluck('task_id') as string[];
        await this.assertDeletedChecklistsWritable(trx, context.tenant, taskIds, decisions.flatMap(authorizedProjectionRedactions));
        await ProjectModel.deletePhase(trx, context.tenant, phaseId, { userId: context.userId });
      }));
    }


  // Project materials: thin callers of the shared inventory cores (packages/inventory/src/lib/materials.ts),
  // the same ones the project server actions call. Stock, serialized-unit and validation rules live there.

  /** Lists a project's materials with product name and SKU. Catalog unit cost is not part of the REST shape. */
  async getProjectMaterials(projectId: string, context: ServiceContext): Promise<IProjectMaterial[]> {
    const knex = await this.getDbForContext(context);
    const rows = await listMaterials(knex, context.tenant, 'project', projectId);
    // LEVERAGE: pattern rest-material-cost-strip — same strip as TicketService.getTicketMaterials.
    return rows.map(({ catalog_unit_cost: _cost, catalog_cost_currency: _costCurrency, ...material }: any) =>
      normalizeProjectMaterial(material)) as IProjectMaterial[];
  }

  /**
   * Adds a material through the shared addMaterial core. client_id comes from the project inside the core
   * (never from the body), and allow_reserved_override is never passed: reserved or held stock is refused.
   */
  async addProjectMaterial(
    projectId: string,
    input: CreateProjectMaterialData | ((trx: Knex.Transaction) => Promise<CreateProjectMaterialData>),
    context: ServiceContext,
  ): Promise<IProjectMaterial & { warnings?: string[] }> {
    const knex = await this.getDbForContext(context);

    let created: { project_material_id?: string };
    // Surface warnings after the owning transaction has committed and flushed delivery hooks.
    const assetWarnings: string[] = [];
    try {
      created = await withTransaction(knex, async (trx) => {
        const data = typeof input === 'function' ? await input(trx) : input;
        // Direct service callers still run the record decision under the project lock; controller
        // callbacks already authorize inside this transaction before validating the body.
        if (typeof input !== 'function') {
          await this.assertProjectIdAction(trx, context, projectId, 'update');
        }
        return (await addMaterial(
          trx,
          context.tenant,
          {
            parent_type: 'project',
            parent_id: projectId,
            service_id: data.service_id,
            quantity: data.quantity,
            rate: data.rate,
            currency_code: data.currency_code,
            description: data.description ?? null,
            unit_id: data.unit_id ?? null,
            billing_destination: data.billing_destination,
            billing_schedule_entry_id: data.billing_schedule_entry_id ?? null,
          },
          context.userId ?? null,
          { assetWarnings },
        )) as { project_material_id?: string };
      });
    } catch (error) {
      const name = (error as Error)?.name;
      if (error instanceof MaterialValidationError || name === 'MaterialValidationError') {
        const e = error as MaterialValidationError;
        if (e.path === 'project_id') {
          throw new NotFoundError('Project not found');
        }
        throw new ValidationError('Validation failed', [{ path: [e.path], message: e.message }]);
      }
      // Stock that is short, reserved for or held by a sales order is a clean refusal on quantity.
      if (error instanceof InsufficientStockError || name === 'InsufficientStockError') {
        const includeCounts = await hasApiContextPermission(context, 'inventory', 'read', knex);
        const message = error instanceof InsufficientStockError
          ? insufficientStockMessageFrom(error, { includeCounts })
          : (error as Error).message;
        throw new ValidationError('Validation failed', [{ path: ['quantity'], message }]);
      }
      throw error;
    }

    const material = await this.getProjectMaterialById(created.project_material_id as string, context);
    if (!material) {
      throw new Error('Created material could not be loaded');
    }
    return assetWarnings.length ? { ...material, warnings: assetWarnings } : material;
  }

  /**
   * Deletes a material and restores its stock through the shared deleteMaterial core. The core takes only the
   * material id, so ownership is confirmed here first: a material of another project (or tenant) is a 404 and
   * is never touched.
   */
  async deleteProjectMaterial(projectId: string, materialId: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);

    let deleted: boolean;
    try {
      deleted = await withTransaction(knex, async (trx) => {
        await this.assertProjectIdAction(trx, context, projectId, 'update');

        const owned = await scopedTable(trx, context.tenant, 'project_materials')
          .where({ project_material_id: materialId, project_id: projectId })
          .first('project_material_id');
        if (!owned) {
          throw new NotFoundError('Project material not found');
        }

        return deleteMaterial(trx, context.tenant, 'project', materialId, context.userId ?? null);
      });
    } catch (error) {
      // LEVERAGE: friction material-billed-delete-untyped — deleteMaterial throws a bare Error for billed materials, so callers match its message text.
      if ((error as Error)?.message === 'Cannot delete a billed material.') {
        throw new ConflictError((error as Error).message);
      }
      throw error;
    }
    if (!deleted) {
      throw new NotFoundError('Project material not found');
    }
  }

  private async getProjectMaterialById(materialId: string, context: ServiceContext): Promise<IProjectMaterial | null> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);
    const query = db.table('project_materials as pm') as Knex.QueryBuilder<any, any>;
    db.tenantJoin(query, 'service_catalog as sc', 'pm.service_id', 'sc.service_id', { type: 'left' });
    const material = await query
      .where({ 'pm.project_material_id': materialId })
      .select('pm.*', 'sc.service_name as service_name', 'sc.sku as sku')
      .first();
    return material ? (normalizeProjectMaterial(material) as IProjectMaterial) : null;
  }


  // Project tasks
  async getTasks(projectId: string, context: ServiceContext, filters?: ExternalLinkFilters): Promise<IProjectTask[]> {
      const knex = await this.getDbForContext(context);
      
      // First check if the project exists
      const project = await this.getById(projectId, context);
      if (!project) {
        throw new NotFoundError('Project not found');
      }
      const db = tenantDb(knex, context.tenant);
      
      // Check if there are any phases for this project
      const phases = await db.table('project_phases')
        .where({ project_id: projectId })
        .select('phase_id');
        
      if (phases.length === 0) {
        // No phases means no tasks
        return [];
      }
      
      const query = db.table('project_tasks');
      db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
      await this.applyExternalLinkFilter(
        query, { table: 'project_tasks', key: 'task_id', entityType: 'project_task' }, filters, knex, context,
      );
      return await query
        .where({
          'project_phases.project_id': projectId
        })
        .select('project_tasks.*')
        .orderBy([
          { column: 'project_tasks.order_key', order: 'asc' },
          { column: 'project_tasks.wbs_code', order: 'asc' }
        ]) as unknown as IProjectTask[];
    }


  async createTask(phaseId: string, data: CreateProjectTaskData, context: ServiceContext): Promise<IProjectTask> {
    return (await this.createTaskWithDecisions(phaseId, data, context)).record;
  }

  async createTaskWithDecisions(
    phaseId: string, data: CreateProjectTaskData, context: ServiceContext, expectedProjectId?: string,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<IProjectTask>> {
      const knex = await this.getDbForContext(context);
      
      return withRestTaskErrors(() => withTransaction(knex, async (trx) => {
        const gate = await this.assertPhaseProjectActionAllowed(trx, context, phaseId, expectedProjectId);
        assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'project_tasks', submittedFields);
        const db = tenantDb(trx, context.tenant);
        const phase = await db.table('project_phases')
          .where({ phase_id: phaseId })
          .first();
  
        if (!phase) {
          throw new NotFoundError('Phase not found');
        }
  
        // The task's status mapping must belong to this project and be within
        // the phase's effective status scope. A default-scope mapping is out of
        // scope once the phase has its own scoped mappings; writing one would
        // silently drop the task from the phase's columns.
        if (!data.project_status_mapping_id) {
          throw new ValidationError('Task must specify a project status');
        }
        const statusMapping = await ProjectModel.getProjectStatusMapping(trx, context.tenant, data.project_status_mapping_id);
        if (!statusMapping || statusMapping.project_id !== phase.project_id) {
          throw new ValidationError('Task status does not belong to this project');
        }
        const isInScope = await ProjectModel.isTaskStatusMappingInScope(
          trx,
          context.tenant,
          phase.project_id,
          phaseId,
          data.project_status_mapping_id
        );
        if (!isInScope) {
          throw new ValidationError('Task status is not in the selected phase\'s status scope');
        }
  
        // The WBS code is always generated.
        const { wbs_code: _wbsCode, external_links: externalLinks, ...taskData } = data;
        const task = await createProjectTask(trx, context.tenant, { userId: context.userId }, {
          phaseId,
          data: withViaPrincipal(context, taskData, 'created_via_principal_id') as unknown as NewProjectTask,
        }) as IProjectTask;
        await this.associateTaskDescriptionImages(trx, context, task);
        if (externalLinks?.length) await this.addTaskExternalLinks(trx, context, task.task_id, externalLinks);
        return { record: task, decisions: gate ? [gate.readable, gate.writable] : [] };
      }));
    }


  /** Links a task is created with. A refused link takes the task with it; events go out after commit. */
  private async addTaskExternalLinks(
    trx: Knex.Transaction, context: ServiceContext, taskId: string, links: NonNullable<CreateProjectTaskData['external_links']>,
  ): Promise<void> {
    if (!(await this.canUseExternalLinks(trx, context, await createPredicateGuard(trx, context, 'project')))) {
      throw new ForbiddenError('Permission denied: Cannot access project links');
    }
    const actor: ExternalLinkActor = { type: 'user', userId: context.userId };
    const rows = await persistExternalLinksForOwner(
      trx, context.tenant, links.map((fields) => ({ target: { entity_type: 'project_task', task_id: taskId }, fields })), actor,
    );
    for (const row of rows) queueExternalLinkEvent(trx, 'ADDED', context.tenant, row, actor);
  }


  async updateTask(taskId: string, data: InternalUpdateProjectTaskData, context: ServiceContext): Promise<IProjectTask> {
    return (await this.updateTaskWithDecisions(taskId, data, context)).record;
  }

  async updateTaskWithDecisions(
    taskId: string, data: InternalUpdateProjectTaskData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<IProjectTask>> {
      const knex = await this.getDbForContext(context);
      
      return withRestTaskErrors(() => withTransaction(knex, async (trx) => {
        const gate = await this.assertTaskProjectActionAllowed(trx, context, taskId);
        assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'project_tasks', submittedFields);
        const { actual_hours: _derivedActualHours, wbs_code: _wbs, ...patch } = data as InternalUpdateProjectTaskData & { actual_hours?: number };
        // REST supplies Markdown and clears the internal editor field. Preserve
        // the richer representation when the projection itself did not change.
        if (patch.description !== undefined) {
          const stored = await scopedTable(trx, context.tenant, 'project_tasks')
            .where({ task_id: taskId })
            .forUpdate()
            .first('description', 'description_rich_text');
          if (stored && stored.description === patch.description) delete patch.description_rich_text;
          // The caller need not have named the editor content for this write to overwrite it.
          if (stored?.description_rich_text != null && patch.description_rich_text !== undefined
            && patch.description_rich_text !== stored.description_rich_text) {
            assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'project_tasks', ['description_rich_text']);
          }
        }

        const { before, task } = await updateProjectTask(trx, context.tenant, { userId: context.userId }, {
          taskId,
          patch: patch as ProjectTaskPatch,
        }) as { before: IProjectTask; task: IProjectTask };
        if (patch.description !== undefined || patch.description_rich_text !== undefined) {
          await this.associateTaskDescriptionImages(trx, context, task, before);
        }
        return { record: task, decisions: gate ? [gate.readable, gate.writable] : [] };
      }));
    }


  /** Same rules as the web app: refused while time is logged, otherwise the task goes with everything attached to it. */
  async deleteTask(taskId: string, context: ServiceContext): Promise<void> {
      const knex = await this.getDbForContext(context);
      
      await withRestTaskErrors(() => withTransaction(knex, async (trx) => {
        const gate = await this.assertTaskProjectActionAllowed(trx, context, taskId);
        const decisions = gate ? [gate.readable, gate.writable] : [];
        await this.assertDeletedChecklistsWritable(trx, context.tenant, [taskId], decisions.flatMap(authorizedProjectionRedactions));
        const deleted = await deleteProjectTasks(trx, context.tenant, { userId: context.userId }, [taskId], {
          // C6: release staging claims/boxes on the task (task FKs are NO ACTION) before the delete.
          beforeDelete: () => releaseStagingForTask(trx, context.tenant, taskId, context.userId ?? null),
        });
        if (deleted === 0) {
          throw new NotFoundError('Project task not found');
        }
      }));
    }


  // Task checklist items
  async getTaskChecklistItems(taskId: string, context: ServiceContext): Promise<ITaskChecklistItem[]> {
      const knex = await this.getDbForContext(context);
      
      return scopedTable<ITaskChecklistItem>(knex, context.tenant, 'task_checklist_items')
        .where({ task_id: taskId })
        .orderBy('order_number');
    }


  async createChecklistItem(taskId: string, data: CreateTaskChecklistItemData, context: ServiceContext): Promise<ITaskChecklistItem> {
    return (await this.createChecklistItemWithDecisions(taskId, data, context)).record;
  }

  async createChecklistItemWithDecisions(
    taskId: string, data: CreateTaskChecklistItemData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<ITaskChecklistItem>> {
      const knex = await this.getDbForContext(context);
      
      return withRestTaskErrors(() => withTransaction(knex, async (trx) => {
        const gate = await this.assertTaskProjectActionAllowed(trx, context, taskId);
        assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'task_checklist_items', submittedFields);
        const items = await this.getTaskChecklistItems(taskId, { ...context, db: trx });
        const [item] = await addProjectTaskChecklistItems(trx, context.tenant, { userId: context.userId }, {
          taskId,
          items: [{ ...data, order_number: data.order_number ?? items.length + 1 }],
        });
        return { record: item, decisions: gate ? [gate.readable, gate.writable] : [] };
      }));
    }

  /** Update one checklist item; the item must belong to the task in the path. */
  async updateChecklistItem(taskId: string, checklistItemId: string, data: UpdateTaskChecklistItemData, context: ServiceContext): Promise<ITaskChecklistItem> {
    return (await this.updateChecklistItemWithDecisions(taskId, checklistItemId, data, context)).record;
  }

  async updateChecklistItemWithDecisions(
    taskId: string, checklistItemId: string, data: UpdateTaskChecklistItemData, context: ServiceContext,
    submittedFields: readonly string[] = definedFields(data),
  ): Promise<ChildMutationResult<ITaskChecklistItem>> {
    const knex = await this.getDbForContext(context);

    return withRestTaskErrors(() => withTransaction(knex, async (trx) => {
      const gate = await this.assertTaskProjectActionAllowed(trx, context, taskId);
      assertSubmittedFieldsWritable(gate ? [gate.readable, gate.writable] : [], 'task_checklist_items', submittedFields);
      // The writer rechecks, under the task lock taken above, that the item is on this task.
      const item = await updateProjectTaskChecklistItem(trx, context.tenant, { userId: context.userId }, { taskId, itemId: checklistItemId, patch: data });
      return { record: item, decisions: gate ? [gate.readable, gate.writable] : [] };
    }));
  }

  async deleteChecklistItem(taskId: string, checklistItemId: string, context: ServiceContext): Promise<void> {
    const knex = await this.getDbForContext(context);

    await withRestTaskErrors(() => withTransaction(knex, async (trx) => {
      const gate = await this.assertTaskProjectActionAllowed(trx, context, taskId);
      const decisions = gate ? [gate.readable, gate.writable] : [];
      asForbidden(() => assertProjectChecklistWritable(decisions.flatMap(authorizedProjectionRedactions)));
      await deleteProjectTaskChecklistItem(trx, context.tenant, { userId: context.userId }, { taskId, itemId: checklistItemId });
    }));
  }


  // Project ticket links

  /**
   * The project tasks a ticket is linked to, from the ticket's side, with each
   * task's resolved status so a caller can tell when the work it waits on has
   * moved. The project's owner, client and state come along for record-level
   * authorization.
   */
  async getTicketProjectLinks(ticketId: string, context: ServiceContext): Promise<TicketProjectLink[]> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);

    const query = db.table('project_ticket_links');
    db.tenantJoin(query, 'projects', 'project_ticket_links.project_id', 'projects.project_id');
    db.tenantJoin(query, 'project_phases', 'project_ticket_links.phase_id', 'project_phases.phase_id', { type: 'left' });
    db.tenantJoin(query, 'project_tasks', 'project_ticket_links.task_id', 'project_tasks.task_id', { type: 'left' });
    db.tenantJoin(query, 'project_status_mappings as psm', 'project_tasks.project_status_mapping_id', 'psm.project_status_mapping_id', { type: 'left' });
    db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
    db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
    db.tenantJoin(query, 'statuses as ps', 'projects.status', 'ps.status_id', { type: 'left' });

    const links: TicketProjectLink[] = await query
      .where('project_ticket_links.ticket_id', ticketId)
      .select(
        'project_ticket_links.link_id',
        'project_ticket_links.project_id',
        'projects.project_name',
        'projects.project_number',
        'project_ticket_links.phase_id',
        'project_phases.phase_name',
        'project_ticket_links.task_id',
        'project_tasks.task_name',
        'project_tasks.project_status_mapping_id',
        knex.raw('COALESCE(psm.custom_name, s.name, ss.name) as status_name'),
        knex.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed'),
        'project_tasks.updated_at as task_updated_at',
        'project_ticket_links.bill_under_project',
        'project_ticket_links.created_at',
        'projects.assigned_to as project_assigned_to',
        'projects.client_id as project_client_id',
        'projects.status as project_status',
        knex.raw('COALESCE(ps.is_closed, false) as project_is_closed')
      )
      .orderBy('project_ticket_links.created_at');

    if (links.length === 0) {
      return links;
    }

    // `bill_under_project` is the caller's intent, not the outcome: the resolver
    // also requires the project to belong to the ticket's own client, and
    // attributes nothing at all when billable links point at more than one
    // project. Derive the effective answer from the same shared query the ticket
    // page's badge uses, so the API can never promise billing the invoice run
    // will not do.
    const billable = await knex.raw(billableTicketProjectsQuery(), [context.tenant, ticketId]);
    const billableProjectIds: string[] = (billable.rows ?? []).map((row: { project_id: string }) => row.project_id);
    const billingProjectId = billableProjectIds.length === 1 ? billableProjectIds[0] : null;

    return links.map((link) => ({
      ...link,
      bills_as_project_time: link.bill_under_project && link.project_id === billingProjectId,
    }));
  }

  async getProjectTicketLinks(projectId: string, context: ServiceContext): Promise<IProjectTicketLink[]> {
      const knex = await this.getDbForContext(context);
      
      const db = tenantDb(knex, context.tenant);
      const query = db.table('project_ticket_links');
      db.tenantJoin(query, 'tickets', 'project_ticket_links.ticket_id', 'tickets.ticket_id', { type: 'left' });
      db.tenantJoin(query, 'clients', 'tickets.client_id', 'clients.client_id', { type: 'left' });
      return query
        .where({
          'project_ticket_links.project_id': projectId
        })
        .select(
          'project_ticket_links.*',
          'tickets.title as ticket_title',
          'tickets.ticket_number',
          'tickets.status as ticket_status',
          'clients.client_name'
        );
    }


  // Search and export
  async search(searchData: ProjectSearchData, context: ServiceContext): Promise<IProject[]> {
      const knex = await this.getDbForContext(context);
      const tableName = this.tableName; // Capture tableName in scope
      
      const db = tenantDb(knex, context.tenant);
      const query = db.table(tableName);
  
      // Search columns come from the policy guard: hidden columns drop out of the match set, whether they were
      // defaulted or named explicitly in `fields`.
      const guard = await createPredicateGuard(knex, context, 'project');
      const searchColumns = searchData.fields && searchData.fields.length > 0
        ? searchData.fields.map(field => field === 'client_name'
            ? { column: 'clients.client_name', field: 'client_name' }
            : { column: `${tableName}.${field}`, field })
        : ['project_name', 'description', 'wbs_code'].map(field => `${tableName}.${field}`);
      guard.search(query, searchColumns, searchData.query);

      // Apply filters
      if (searchData.status && searchData.status.length > 0) {
        guard.filter(query, `${tableName}.status`, (q, c) => { q.whereIn(c, searchData.status!); });
      }
      if (searchData.client_ids && searchData.client_ids.length > 0) {
        guard.filter(query, `${tableName}.client_id`, (q, c) => { q.whereIn(c, searchData.client_ids!); });
      }
      if (searchData.assigned_to_ids && searchData.assigned_to_ids.length > 0) {
        guard.filter(query, `${tableName}.assigned_to`, (q, c) => { q.whereIn(c, searchData.assigned_to_ids!); });
      }
      if (!searchData.include_inactive) {
        guard.filter(query, `${tableName}.is_inactive`, (q, c) => { q.where(c, false); });
      }

      // Add client join for client name search
      db.tenantJoin(query, 'clients', `${tableName}.client_id`, 'clients.client_id', { type: 'left' });
      query
        .select(`${tableName}.*`, 'clients.client_name')
        .orderBy(`${tableName}.project_name`)
        .limit(searchData.limit || 25);
  
      return await query as IProject[];
    }


  // Statistics
  async getStatistics(context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      const tableName = this.tableName;
      const db = tenantDb(knex, context.tenant);
      
      const statsQuery = db.table(tableName);
      db.tenantJoin(statsQuery, 'statuses', `${tableName}.status`, 'statuses.status_id', { type: 'left' });
      const stats = await statsQuery
        .select([
          knex.raw('COUNT(*) as total_projects'),
          knex.raw(`COUNT(CASE WHEN statuses.name = 'Active' THEN 1 END) as active_projects`),
          knex.raw(`COUNT(CASE WHEN statuses.name = 'Completed' THEN 1 END) as completed_projects`),
          knex.raw(`COUNT(CASE WHEN statuses.name = 'On Hold' THEN 1 END) as on_hold_projects`),
          knex.raw(`COUNT(CASE WHEN statuses.name = 'Cancelled' THEN 1 END) as cancelled_projects`),
          knex.raw(`COUNT(CASE WHEN ${tableName}.end_date < NOW() AND statuses.name != 'Completed' THEN 1 END) as overdue_projects`),
          knex.raw(`SUM(${tableName}.budgeted_hours) as total_budgeted_hours`),
          knex.raw(`COUNT(CASE WHEN ${tableName}.created_at >= date_trunc('month', NOW()) THEN 1 END) as projects_created_this_month`),
          knex.raw(`COUNT(CASE WHEN statuses.name = 'Completed' AND ${tableName}.updated_at >= date_trunc('month', NOW()) THEN 1 END) as projects_completed_this_month`)
        ])
        .first() as any;
  
      // Get projects by status
      const projectsByStatusQuery = db.table(tableName);
      db.tenantJoin(projectsByStatusQuery, 'statuses', `${tableName}.status`, 'statuses.status_id', { type: 'left' });
      const projectsByStatus = await projectsByStatusQuery
        .groupBy('statuses.name')
        .select('statuses.name as status', knex.raw('COUNT(*) as count'));
  
      // Get projects by client
      const projectsByClientQuery = db.table(tableName);
      db.tenantJoin(projectsByClientQuery, 'clients', `${tableName}.client_id`, 'clients.client_id');
      const projectsByClient = await projectsByClientQuery
        .groupBy('clients.client_name')
        .select('clients.client_name', knex.raw('COUNT(*) as count'))
        .limit(10);
  
      return {
        total_projects: parseInt(stats.total_projects as string),
        active_projects: parseInt(stats.active_projects as string),
        completed_projects: parseInt(stats.completed_projects as string),
        on_hold_projects: parseInt(stats.on_hold_projects as string),
        cancelled_projects: parseInt(stats.cancelled_projects as string),
        overdue_projects: parseInt(stats.overdue_projects as string),
        total_budgeted_hours: parseFloat(stats.total_budgeted_hours as string) || 0,
        projects_created_this_month: parseInt(stats.projects_created_this_month as string),
        projects_completed_this_month: parseInt(stats.projects_completed_this_month as string),
        projects_by_status: projectsByStatus.reduce((acc: any, row: any) => {
          acc[row.status] = parseInt(row.count);
          return acc;
        }, {}),
        top_clients_by_project_count: projectsByClient.map((row: any) => ({
          client_name: row.client_name,
          project_count: parseInt(row.count)
        }))
      };
    }


  // Helper methods
  private async getDefaultProjectStatus(context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      
      // First try to find a status marked as default
      let status = await this.buildProjectStatusQuery(knex, context)
        .where({ is_default: true })
        .first();
      
      // If no default status, get the first one by order
      if (!status) {
        status = await this.buildProjectStatusQuery(knex, context)
          .orderBy('order_number')
          .first();
      }
  
      if (!status) {
        throw new ConflictError('No default project status found');
      }
  
      return status;
    }

  private buildProjectStatusQuery(knex: Knex, context: ServiceContext) {
    return scopedTable(knex, context.tenant, 'statuses')
      .andWhere((query) => {
        query.where('status_type', 'project').orWhere('item_type', 'project');
      });
  }

  // Helper method to check if a string is a valid UUID
  private isUUID(str: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(str);
  }

  // Helper method to resolve status names to UUIDs
  private async resolveStatusNameToId(statusName: string, context: ServiceContext): Promise<string> {
    const knex = await this.getDbForContext(context);
    
    // Map common status names to database names
    const statusNameMap: Record<string, string> = {
      'planning': 'Planning',
      'active': 'Active', 
      'on_hold': 'On Hold',
      'completed': 'Completed',
      'cancelled': 'Cancelled',
      'in_progress': 'Active' // Map in_progress to Active
    };

    const dbStatusName = statusNameMap[statusName.toLowerCase()] || statusName;
    
    const status = await this.buildProjectStatusQuery(knex, context)
      .where({ name: dbStatusName })
      .first();

    if (!status) {
      throw new ValidationError(`Invalid status: ${statusName}`);
    }

    return status.status_id;
  }


  private async setupDefaultStatusMappings(
    projectId: string,
    context: ServiceContext,
    trx: Knex.Transaction,
  ): Promise<void> {
    const customStatuses = await ProjectModel.getStatusesByType(trx, context.tenant, 'project_task');
    const mappings = customStatuses.length
      ? customStatuses.map(status => ({ status_id: status.status_id, is_standard: false }))
      : (await ProjectModel.getStandardStatusesByType(trx, context.tenant, 'project_task'))
          .map(status => ({ standard_status_id: status.standard_status_id, is_standard: true }));

    for (const [index, mapping] of mappings.entries()) {
      await ProjectModel.addProjectStatusMapping(trx, context.tenant, projectId, {
        ...mapping, custom_name: null, display_order: index + 1, is_visible: true,
      });
    }
  }

  private async getProjectStatistics(projectId: string, context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      
      const [phaseCount, taskStats] = await Promise.all([
        scopedTable(knex, context.tenant, 'project_phases')
          .where({ project_id: projectId })
          .count('* as count')
          .first(),
        (() => {
          const db = tenantDb(knex, context.tenant);
          const query = db.table('project_tasks');
          db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
          db.tenantJoin(
            query,
            'project_status_mappings as project_status_mapping',
            'project_tasks.project_status_mapping_id',
            'project_status_mapping.project_status_mapping_id',
            { type: 'left' }
          );
          db.tenantJoin(
            query,
            'standard_statuses',
            'project_status_mapping.standard_status_id',
            'standard_statuses.standard_status_id',
            { type: 'left' }
          );
          return query
          .where({
            'project_phases.project_id': projectId
          })
          .select([
            knex.raw('COUNT(*) as total_tasks'),
            knex.raw(`COUNT(CASE WHEN project_status_mapping.is_closed THEN 1 END) as completed_tasks`),
            knex.raw('SUM(project_tasks.estimated_hours) as total_estimated_hours'),
            knex.raw('SUM(project_tasks.actual_hours) as total_actual_hours')
          ])
          .first();
        })()
      ]);
  
      const totalTasks = parseInt(taskStats?.total_tasks || '0');
      const completedTasks = parseInt(taskStats?.completed_tasks || '0');
  
      return {
        phase_count: parseInt(phaseCount?.count+'' || '0'),
        total_tasks: totalTasks,
        completed_tasks: completedTasks,
        pending_tasks: totalTasks - completedTasks,
        completion_percentage: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
        total_estimated_hours: parseFloat(taskStats?.total_estimated_hours || '0'),
        total_actual_hours: parseFloat(taskStats?.total_actual_hours || '0')
      };
    }


  private async getProjectClient(clientId: string, context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      
      return scopedTable(knex, context.tenant, 'clients')
        .where({ client_id: clientId })
        .select('client_id', 'client_name', 'email', 'phone_no')
        .first();
    }


  private async getProjectContact(contactId: string, context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      
      return scopedTable(knex, context.tenant, 'contacts')
        .where({ contact_name_id: contactId })
        .select('contact_name_id', 'full_name', 'email', 'phone_number')
        .first();
    }


  private async getProjectAssignedUser(userId: string, context: ServiceContext): Promise<any> {
      const knex = await this.getDbForContext(context);
      
      return scopedTable(knex, context.tenant, 'users')
        .where({ user_id: userId })
        .select('user_id', 'first_name', 'last_name', 'email')
        .first();
    }

  // Service method aliases for controller compatibility
  async searchProjects(searchData: any, context: ServiceContext): Promise<any[]> {
    return this.search(searchData, context);
  }

  async getProjectStats(context: ServiceContext): Promise<any> {
    return this.getStatistics(context);
  }

  async exportProjects(filters: any, format: string, context: ServiceContext): Promise<any> {
    const knex = await this.getDbForContext(context);
    const tableName = this.tableName;
    const db = tenantDb(knex, context.tenant);
    const query = db.table(tableName);
    db.tenantJoin(query, 'clients', `${tableName}.client_id`, 'clients.client_id', { type: 'left' });
    db.tenantJoin(query, 'contacts', `${tableName}.contact_name_id`, 'contacts.contact_name_id', { type: 'left' });
    db.tenantJoin(query, 'users', `${tableName}.assigned_to`, 'users.user_id', { type: 'left' });
    query
      .select(
        `${tableName}.*`,
        'clients.client_name',
        'contacts.full_name as contact_name',
        knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as assigned_user_name`)
      )
      .orderBy(`${tableName}.project_name`);

    // Apply filters through the policy guard (hidden columns match nothing)
    const guard = await createPredicateGuard(knex, context, 'project');
    if (filters.project_name) {
      guard.filter(query, `${tableName}.project_name`, (q, c) => { q.where(c, 'ilike', `%${filters.project_name}%`); });
    }
    if (filters.client_id) {
      guard.filter(query, `${tableName}.client_id`, (q, c) => { q.where(c, filters.client_id); });
    }
    if (filters.status) {
      guard.filter(query, `${tableName}.status`, (q, c) => { q.where(c, filters.status); });
    }
    if (filters.assigned_to) {
      guard.filter(query, `${tableName}.assigned_to`, (q, c) => { q.where(c, filters.assigned_to); });
    }
    if (filters.start_date_from) {
      guard.filter(query, `${tableName}.start_date`, (q, c) => { q.where(c, '>=', filters.start_date_from); });
    }
    if (filters.start_date_to) {
      guard.filter(query, `${tableName}.start_date`, (q, c) => { q.where(c, '<=', filters.start_date_to); });
    }
    if (filters.is_inactive !== undefined) {
      guard.filter(query, `${tableName}.is_inactive`, (q, c) => { q.where(c, filters.is_inactive); });
    }

    const projects = await query;

    if (format === 'csv') {
      return this.convertToCSV(projects);
    }

    return projects;
  }

  async getProjectTasks(projectId: string, context: ServiceContext, filters?: ExternalLinkFilters): Promise<any[]> {
    // Use existing getTasks method
    return this.getTasks(projectId, context, filters);
  }

  async getProjectTaskStatusMappings(
    projectId: string,
    context: ServiceContext,
  ): Promise<IProjectStatusMapping[]> {
    const knex = await this.getDbForContext(context);

    const project = await this.getById(projectId, context);
    if (!project) {
      throw new NotFoundError('Project not found');
    }

    const db = tenantDb(knex, context.tenant);
    const query = db.table('project_status_mappings as psm')
      .where({ 'psm.project_id': projectId });
    db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
    db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });

    query
      .select(
        'psm.*',
        knex.raw('COALESCE(psm.custom_name, s.name, ss.name) as status_name'),
        knex.raw('COALESCE(psm.custom_name, s.name, ss.name) as name'),
        knex.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed'),
      );

    return query.orderBy('psm.display_order');
  }

  async getProjectTickets(projectId: string, pagination: any, context: ServiceContext): Promise<{data: any[], total: number}> {
    const knex = await this.getDbForContext(context);
    
    // Get tickets related to this project through project_ticket_links
    const db = tenantDb(knex, context.tenant);
    const baseQuery = db.table('project_ticket_links');
    db.tenantJoin(baseQuery, 'tickets', 'project_ticket_links.ticket_id', 'tickets.ticket_id', { type: 'left' });
    db.tenantJoin(baseQuery, 'clients', 'tickets.client_id', 'clients.client_id', { type: 'left' });
    db.tenantJoin(baseQuery, 'users', 'tickets.assigned_to', 'users.user_id', { type: 'left' });
    baseQuery
      .where({
        'project_ticket_links.project_id': projectId
      })
      .select(
        'tickets.*',
        'clients.client_name',
        knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as assigned_user_name`),
        'project_ticket_links.created_at as link_created_at'
      );

    // Get total count
    const countQuery = baseQuery.clone().clearSelect().count('* as count');
    const [{ count }] = (await countQuery) as Array<{ count: string }>;

    // Apply pagination
    const page = pagination.page || 1;
    const limit = pagination.limit || 25;
    const offset = (page - 1) * limit;
    
    const tickets = await baseQuery
      .limit(limit)
      .offset(offset)
      .orderBy('project_ticket_links.created_at', 'desc');

    // Staff information: client portal callers never receive a ticket's contact group.
    if (isClientUserType(context.user?.user_type)) {
      for (const ticket of tickets) delete ticket.contact_group_id;
    }

    return {
      data: tickets,
      total: parseInt(count as string)
    };
  }

  // Helper method to convert data to CSV
  private convertToCSV(data: any[]): string {
    if (data.length === 0) return '';
    
    const headers = Object.keys(data[0]);
    const csvHeaders = headers.join(',');
    const csvRows = data.map(row => 
      headers.map(header => {
        const value = row[header];
        // Escape quotes and wrap in quotes if contains comma
        if (typeof value === 'string' && (value.includes(',') || value.includes('"'))) {
          return `"${value.replace(/"/g, '""')}"`;
        }
        return value;
      }).join(',')
    );
    
    return [csvHeaders, ...csvRows].join('\n');
  }

  /**
   * Bulk update projects - custom implementation
   */
  async bulkUpdateProjects(projectIds: string[], updates: UpdateProjectData, context: ServiceContext): Promise<ProjectMutationResult[]> {
    // Same status forms as update(): any tenant status name, not only the request schema's enum.
    const patch = updateProjectSchema.extend({ status: z.string().min(1).optional() }).parse(updates);
    const knex = await this.getDbForContext(context);
    
    return withTransaction(knex, async (trx) => {
      // Keep response and patch order while locking all addressed projects in
      // database UUID order, including when the input uses mixed-case IDs.
      await tenantDb(trx, context.tenant).table('projects')
        .whereIn('project_id', projectIds).orderBy('project_id').forUpdate().select('project_id');
      const results: ProjectMutationResult[] = [];

      for (const projectId of projectIds) {
        results.push(await this.updateWithDecisions(projectId, patch, { ...context, db: trx }));
      }
      
      return results;
    });
  }

  /**
   * Bulk assign projects
   */
  async bulkAssign(projectIds: string[], assignToUserId: string, context: ServiceContext): Promise<ProjectMutationResult[]> {
    return this.bulkUpdateProjects(projectIds, { assigned_to: assignToUserId }, context);
  }

  /**
   * Bulk status update
   */
  async bulkStatusUpdate(projectIds: string[], status: string, context: ServiceContext): Promise<ProjectMutationResult[]> {
    return this.bulkUpdateProjects(projectIds, { status }, context);
  }

  /**
   * List project phases
   */
  async listPhases(projectId: string, context: ServiceContext): Promise<IProjectPhase[]> {
    return this.getPhases(projectId, context);
  }

  /**
   * List tasks for a phase
   */
  async listPhaseTasks(phaseId: string, context: ServiceContext, filters?: ExternalLinkFilters): Promise<IProjectTask[]> {
    const knex = await this.getDbForContext(context);
    
    const query = scopedTable<IProjectTask>(knex, context.tenant, 'project_tasks');
    await this.applyExternalLinkFilter(
      query, { table: 'project_tasks', key: 'task_id', entityType: 'project_task' }, filters, knex, context,
    );
    const tasks = await query
      .where({
        phase_id: phaseId
      })
      .orderBy([
        { column: 'order_key', order: 'asc' },
        { column: 'wbs_code', order: 'asc' }
      ]);

    return tasks;
  }

  /**
   * Get task by ID
   */
  /**
   * One task with the names a detail view needs: phase and project, the
   * resolved status (custom mapping name, then project status, then standard),
   * the assignee and the priority. Mobile opens tasks by id from pushes and
   * deep links, so the row has to stand on its own.
   */
  async getTaskById(taskId: string, context: ServiceContext): Promise<(IProjectTask & {
    phase_name?: string | null;
    project_id?: string | null;
    project_name?: string | null;
    client_id?: string | null;
    status_name?: string | null;
    is_closed?: boolean;
    assigned_user_name?: string | null;
    priority_name?: string | null;
    effective_service_id?: string | null;
    service_source?: ProjectServiceSource | null;
    service_name?: string | null;
  }) | null> {
    const knex = await this.getDbForContext(context);
    const db = tenantDb(knex, context.tenant);

    const query = scopedTable(knex, context.tenant, 'project_tasks');
    db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id', { type: 'left' });
    db.tenantJoin(query, 'projects', 'project_phases.project_id', 'projects.project_id', { type: 'left' });
    db.tenantJoin(query, 'project_status_mappings as psm', 'project_tasks.project_status_mapping_id', 'psm.project_status_mapping_id', { type: 'left' });
    db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
    db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
    db.tenantJoin(query, 'users as assignee', 'project_tasks.assigned_to', 'assignee.user_id', { type: 'left' });
    db.tenantJoin(query, 'priorities as pri', 'project_tasks.priority_id', 'pri.priority_id', { type: 'left' });
    // One catalog join per level so the name matches the id the COALESCE picked.
    db.tenantJoin(query, 'service_catalog as task_service', 'project_tasks.service_id', 'task_service.service_id', { type: 'left' });
    db.tenantJoin(query, 'service_catalog as phase_service', 'project_phases.service_id', 'phase_service.service_id', { type: 'left' });
    db.tenantJoin(query, 'service_catalog as project_service', 'projects.service_id', 'project_service.service_id', { type: 'left' });

    const task = await query
      .where('project_tasks.task_id', taskId)
      .select(
        'project_tasks.*',
        'project_phases.phase_name',
        'projects.project_id',
        'projects.project_name',
        'projects.client_id',
        knex.raw('COALESCE(psm.custom_name, s.name, ss.name) as status_name'),
        knex.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed'),
        knex.raw("NULLIF(TRIM(CONCAT(assignee.first_name, ' ', assignee.last_name)), '') as assigned_user_name"),
        'pri.priority_name',
        // The task's own service_id stays in `project_tasks.*`; these three say
        // which service a time entry should actually prefill, and from where.
        knex.raw(`${effectiveServiceIdSql(TASK_SERVICE_ALIASES)} as effective_service_id`),
        knex.raw(`${effectiveServiceSourceSql(TASK_SERVICE_ALIASES)} as service_source`),
        knex.raw(`${effectiveServiceNameSql(TASK_SERVICE_CATALOG_ALIASES)} as service_name`),
      )
      .first();

    return task || null;
  }


}
