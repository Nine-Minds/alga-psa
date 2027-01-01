import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { coManagedReadWriteRedactions, withCoManagedSharedWork, type CoManagedSharedResource } from './sharedWork';
import { snapshotCoManagedSessionActor, isCoManagedUuid, CoManagedSharedWorkError, type CoManagedSessionActor } from './sharedWorkIdentity';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import { isCoManagedTaskResourceHidden, CO_MANAGED_PROJECT_FIELD_SOURCE, CO_MANAGED_PHASE_FIELD_SOURCE,
  CO_MANAGED_TASK_FIELD_SOURCE, projectCoManagedRow } from './sharedWorkProjection';
import { CO_MANAGED_PROJECT_COLUMNS as projectColumns, CO_MANAGED_PHASE_COLUMNS as phaseColumns,
  CO_MANAGED_TASK_COLUMNS as taskColumns, CO_MANAGED_STATUS_MAPPING_COLUMNS as statusColumns,
  canExposeCoManagedPhaseStatusMappings, coManagedTaskChangeAliases, projectCoManagedProjectCollaboration, coManagedHiddenColumns, coManagedProjectFamilyMask } from './projectFieldMask';
import { isCoManagedTaskAssignmentAvailable, projectCoManagedProjectTaskReferenceSummary, readCoManagedProjectTaskReferences, type CoManagedProjectTaskReferenceSummary } from './projectTaskReference';
import { readCoManagedCustomerOrganizationName } from './projectTaskQueue';
import { assertCoManagedProjectWorkServed } from './projectTaskGate';

/**
 * Everything the native project screen needs for ONE admitted shared project, read inside a single
 * `withCoManagedSharedWork(... 'read')` admission. Display names only: no user ids, client ids or avatar urls.
 * Redacted fields are null. Hidden resources and identifiers suppress the corresponding rows.
 */
export interface CoManagedSharedProjectScreenStatus {
  statusMappingId: string; phaseId: string | null; name: string | null; customName: string | null; displayOrder: number | null;
  isVisible: boolean | null; isClosed: boolean | null; color: string | null; icon: string | null;
}
export interface CoManagedSharedProjectScreenPhase { phaseId: string; projectId: string; phaseName: string | null; wbsCode: string | null; orderKey: string | null }
export interface CoManagedSharedProjectScreenTask {
  taskId: string; taskName: string; phaseId: string | null; statusMappingId: string | null; dueDate: string | null; wbsCode: string | null;
  orderKey: string | null; taskUpdatedAt: string | null;
  /** The task row's real created_at (same query as the rest of the row). */
  taskCreatedAt: string | null;
  reference: CoManagedProjectTaskReferenceSummary | null;
}
export interface CoManagedSharedProjectScreen {
  project: { projectId: string; projectName: string; statusName: string | null; isClosed: boolean | null; startDate: string | null; endDate: string | null; organizationName: string };
  canCollaborate: boolean;
  phases: CoManagedSharedProjectScreenPhase[];
  /** Project-level (phase_id null) status mappings. */
  statuses: CoManagedSharedProjectScreenStatus[];
  /** Effective statuses per phase: the phase's own mappings, else the project defaults (the native rule). */
  statusesByPhase: Record<string, CoManagedSharedProjectScreenStatus[]>;
  tasks: CoManagedSharedProjectScreenTask[];
  redactedFields: string[];
  /** Task fields (project_tasks column names) hidden from this reader, derived server-side so clients never need the redaction matcher. */
  hiddenTaskFields: string[];
  /** False when the current read or update policy would refuse a task assignment. Names no hidden field. */
  assignmentAvailable: boolean;
}

/** The `project_tasks` fields the native task drawer renders; mirrors PROJECT_TASK_SCREEN_FIELDS in @alga-psa/projects. */
export const CO_MANAGED_SCREEN_TASK_FIELDS = [
  'task_name', 'description', 'project_status_mapping_id', 'phase_id', 'assigned_to', 'assigned_team_id',
  'estimated_hours', 'start_date', 'due_date', 'priority_id', 'task_type_key', 'service_id',
  'checklist_items', 'tags', 'resources', 'dependencies', 'ticket_links',
] as const;

/** Task fields the reader's redactions hide. A hidden status hides `project_status_mapping_id`. */
export function coManagedHiddenTaskFields(redactedFields: readonly string[]): string[] {
  if (isCoManagedTaskResourceHidden(redactedFields)) return [...CO_MANAGED_SCREEN_TASK_FIELDS];
  return CO_MANAGED_SCREEN_TASK_FIELDS.filter(field => isCoManagedReadFieldHidden(redactedFields, coManagedTaskChangeAliases(field)));
}

const iso = (value: unknown): string => value instanceof Date ? value.toISOString() : new Date(value as string).toISOString();
const isoOrNull = (value: unknown): string | null => value == null ? null : iso(value);
const TASK_PAGE = 500;
const PROJECT_SCREEN_FIELDS = {
  projectId: projectColumns.project_id, projectName: { ...projectColumns.project_name, required: true },
  statusName: projectColumns.status_name, isClosed: projectColumns.is_closed, startDate: projectColumns.start_date,
  endDate: projectColumns.end_date,
};
const PHASE_SCREEN_FIELDS = {
  phaseId: phaseColumns.phase_id, projectId: phaseColumns.project_id, phaseName: phaseColumns.phase_name,
  wbsCode: phaseColumns.wbs_code, orderKey: phaseColumns.order_key,
};
const STATUS_SCREEN_FIELDS = {
  statusMappingId: statusColumns.project_status_mapping_id, phaseId: statusColumns.phase_id,
  name: statusColumns.name, customName: statusColumns.custom_name, displayOrder: statusColumns.display_order,
  isVisible: statusColumns.is_visible, isClosed: statusColumns.is_closed, color: statusColumns.color, icon: statusColumns.icon,
};
const TASK_SCREEN_FIELDS = {
  taskId: taskColumns.task_id, taskName: { ...taskColumns.task_name, required: true }, phaseId: taskColumns.phase_id,
  statusMappingId: taskColumns.project_status_mapping_id, dueDate: taskColumns.due_date, wbsCode: taskColumns.wbs_code,
  orderKey: taskColumns.order_key, taskCreatedAt: taskColumns.created_at, taskUpdatedAt: taskColumns.updated_at,
};

export async function getCoManagedSharedProjectScreen(db: Knex, inputActor: CoManagedSessionActor,
  target: { customerTenant: string; relationshipId: string; projectId: string }): Promise<CoManagedSharedProjectScreen> {
  // Gate first: a tenant the capability does not serve never reaches a co_management_* statement.
  const actor = snapshotCoManagedSessionActor(inputActor);
  await assertCoManagedProjectWorkServed(actor.tenant);
  if (!target || ![target.customerTenant, target.relationshipId, target.projectId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  const customerTenant = target.customerTenant.toLowerCase(), relationshipId = target.relationshipId.toLowerCase(), projectId = target.projectId.toLowerCase();

  return withCoManagedSharedWork(db, actor, { tenant: customerTenant, relationshipId, kind: 'project', id: projectId }, 'read', async context => {
    const redacted = context.redactedFields;
    // A project whose name is redacted is dropped as a whole, exactly like the project list does.
    const projectMask = coManagedProjectFamilyMask(redacted, 'project');
    if (projectMask.dropRow || projectMask.title) throw new CoManagedSharedWorkError();
    const customer = tenantDb(context.trx, customerTenant);

    const projectQuery = customer.table('projects').where('projects.project_id', projectId);
    customer.tenantJoin(projectQuery, 'statuses as s', 'projects.status', 's.status_id', { type: 'left' });
    const project = await projectQuery.first('projects.project_name', 'projects.start_date', 'projects.end_date', 's.name as status_name', 's.is_closed as status_is_closed');
    const scope = await customer.table('co_management_project_scopes').where({ relationship_id: relationshipId, project_id: projectId }).first('can_collaborate');
    if (!project || !scope) throw new CoManagedSharedWorkError();
    const metadata = projectCoManagedRow(redacted, PROJECT_SCREEN_FIELDS, {
      projectId, projectName: project.project_name, statusName: project.status_name ?? null,
      isClosed: project.status_is_closed ?? null, startDate: isoOrNull(project.start_date), endDate: isoOrNull(project.end_date),
    }, CO_MANAGED_PROJECT_FIELD_SOURCE.resource);
    if (!metadata) throw new CoManagedSharedWorkError();
    const organizationName = await readCoManagedCustomerOrganizationName(context.trx, customerTenant, redacted);

    const phaseMask = coManagedProjectFamilyMask(redacted, 'project_phase');
    const phaseOrder = coManagedHiddenColumns(redacted, phaseColumns).has('order_key') ? 'phase_id' : 'order_key';
    const phaseRows = phaseMask.dropRow ? [] : await customer.table('project_phases').where('project_id', projectId).orderBy(phaseOrder)
      .select('phase_id', 'project_id', 'phase_name', 'wbs_code', 'order_key');
    const phases: CoManagedSharedProjectScreenPhase[] = phaseRows.flatMap(row => {
      const projected = projectCoManagedRow(redacted, PHASE_SCREEN_FIELDS, {
        phaseId: row.phase_id, projectId: row.project_id, phaseName: row.phase_name,
        wbsCode: row.wbs_code ?? null, orderKey: row.order_key ?? null,
      }, CO_MANAGED_PHASE_FIELD_SOURCE.resource);
      return projected?.phaseId && projected.projectId ? [{ ...projected, phaseId: projected.phaseId, projectId: projected.projectId }] : [];
    });

    // Statuses: the same mappings listCoManagedProjectTaskStatusOptions offers (project-level or phase-level), with the
    // native fallback rule applied for display. Hidden status => no mappings and no task status.
    const statusHidden = coManagedHiddenColumns(redacted, taskColumns).has('project_status_mapping_id');
    let statuses: CoManagedSharedProjectScreenStatus[] = [];
    const statusesByPhase: Record<string, CoManagedSharedProjectScreenStatus[]> = {};
    const hiddenPhaseMappings = new Set<string>();
    if (!statusHidden) {
      const mappingQuery = customer.table('project_status_mappings as psm').where('psm.project_id', projectId);
      customer.tenantJoin(mappingQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
      customer.tenantJoin(mappingQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
      const mappingOrder = coManagedHiddenColumns(redacted, statusColumns).has('display_order') ? 'psm.project_status_mapping_id' : 'psm.display_order';
      const mappings = await mappingQuery.orderBy(mappingOrder).select('psm.project_status_mapping_id', 'psm.phase_id', 'psm.custom_name', 'psm.display_order', 'psm.is_visible',
        context.trx.raw('COALESCE(s.name, ss.name) as name'), context.trx.raw('COALESCE(s.is_closed, ss.is_closed) as is_closed'), 's.color as color', 's.icon as icon') as Array<Record<string, any>>;
      const visiblePhaseIds = new Set(phases.map(phase => phase.phaseId));
      const exposePhaseMappings = canExposeCoManagedPhaseStatusMappings(redacted);
      const all: CoManagedSharedProjectScreenStatus[] = mappings.flatMap(row => {
        // A hidden phase-local mapping must not become a project default or a task label.
        if (row.phase_id && (!exposePhaseMappings || !visiblePhaseIds.has(row.phase_id))) {
          hiddenPhaseMappings.add(row.project_status_mapping_id);
          return [];
        }
        if (!row.custom_name && !row.name) return [];
        const projected = projectCoManagedRow(redacted, STATUS_SCREEN_FIELDS, {
          statusMappingId: row.project_status_mapping_id, phaseId: row.phase_id ?? null, name: row.custom_name || row.name,
          customName: row.custom_name ?? null, displayOrder: Number(row.display_order), isVisible: row.is_visible !== false,
          isClosed: Boolean(row.is_closed), color: row.color ?? null, icon: row.icon ?? null,
        }, ['project_status_mappings']);
        return projected?.statusMappingId ? [{ ...projected, statusMappingId: projected.statusMappingId }] : [];
      });
      statuses = all.filter(status => status.phaseId === null);
      for (const phase of phases) {
        const own = all.filter(status => status.phaseId === phase.phaseId);
        statusesByPhase[phase.phaseId] = own.length ? own : statuses;
      }
    }

    // Tasks: keyset-paged inside this one admission so a large project is complete. A redacted task name drops the rows.
    const tasks: CoManagedSharedProjectScreenTask[] = [];
    const taskMask = coManagedProjectFamilyMask(redacted, 'project_task');
    const taskResourceHidden = taskMask.dropRow || taskMask.title;
    if (!taskResourceHidden && phases.length) {
      let after: string | null = null;
      for (;;) {
        const query = customer.table('project_tasks as task').where('phase.project_id', projectId).orderBy('task.task_id').limit(TASK_PAGE);
        customer.tenantJoin(query, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
        if (after) query.where('task.task_id', '>', after);
        const page = await query.select('task.task_id', 'task.task_name', 'task.phase_id', 'task.project_status_mapping_id', 'task.due_date', 'task.wbs_code', 'task.order_key', 'task.created_at', 'task.updated_at') as Array<Record<string, any>>;
        if (!page.length) break;
        const byTask = await readCoManagedProjectTaskReferences(context, page.map(task => task.task_id));
        for (const task of page) {
          const reference = byTask.get(task.task_id);
          const projected = projectCoManagedRow(redacted, TASK_SCREEN_FIELDS, {
            taskId: task.task_id, taskName: task.task_name, phaseId: task.phase_id,
            statusMappingId: statusHidden || hiddenPhaseMappings.has(task.project_status_mapping_id) ? null : task.project_status_mapping_id ?? null,
            dueDate: isoOrNull(task.due_date), wbsCode: task.wbs_code ?? null, orderKey: task.order_key ?? null,
            taskCreatedAt: isoOrNull(task.created_at), taskUpdatedAt: isoOrNull(task.updated_at),
          }, CO_MANAGED_TASK_FIELD_SOURCE.resource);
          if (!projected?.taskId || projected.taskName == null) continue;
          tasks.push({ ...projected, taskId: projected.taskId, taskName: projected.taskName,
            reference: projectCoManagedProjectTaskReferenceSummary(redacted, reference, { includeUnassigned: true }),
          });
        }
        after = page[page.length - 1].task_id;
        if (page.length < TASK_PAGE) break;
      }
    }

    return {
      project: { ...metadata, projectId, projectName: metadata.projectName!, organizationName },
      canCollaborate: projectCoManagedProjectCollaboration(redacted, Boolean(scope.can_collaborate)), phases, statuses, statusesByPhase, tasks, redactedFields: [...redacted],
      hiddenTaskFields: coManagedHiddenTaskFields(redacted),
      assignmentAvailable: isCoManagedTaskAssignmentAvailable(coManagedReadWriteRedactions(context)),
    };
  });
}

/**
 * Which project a shared task belongs to, resolved through the same L2 admission as a task read. A task link carries only a
 * task id; this is how it reaches the native project screen. Out of scope or hidden => CoManagedSharedWorkError.
 */
export async function locateCoManagedSharedTask(db: Knex, inputActor: CoManagedSessionActor, input: CoManagedSharedResource): Promise<{ projectId: string }> {
  const actor = snapshotCoManagedSessionActor(inputActor);
  await assertCoManagedProjectWorkServed(actor.tenant);
  if (!input || input.kind !== 'project_task' || ![input.tenant, input.id, input.relationshipId].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  const resource: CoManagedSharedResource = { kind: 'project_task', tenant: input.tenant.toLowerCase(), id: input.id.toLowerCase(), relationshipId: input.relationshipId.toLowerCase() };
  return withCoManagedSharedWork(db, actor, resource, 'read', async context => {
    if (coManagedProjectFamilyMask(context.redactedFields, 'project_task').dropRow) throw new CoManagedSharedWorkError();
    const owner = tenantDb(context.trx, resource.tenant);
    const query = owner.table('project_tasks as task').where('task.task_id', resource.id);
    owner.tenantJoin(query, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
    const row = await query.first('phase.project_id');
    if (!row) throw new CoManagedSharedWorkError();
    return { projectId: row.project_id as string };
  });
}
