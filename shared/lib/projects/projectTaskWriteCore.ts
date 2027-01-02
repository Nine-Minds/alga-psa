import { generateKeyBetween } from 'fractional-indexing';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { ProjectTaskChecklistChanges, ProjectTaskDeletedSnapshot } from '@alga-psa/event-schemas';
import type { IProjectTask, ITaskChecklistItem } from '@alga-psa/types';
import { moveTaskLinksToProject } from '../../services/externalLinks/externalLinkPersistence';
import { assertHumanWorkAssignee } from '../humanWork/assertHumanWorkAssignee';
import {
  queueTaskChanged,
  queueTaskChecklistChanged,
  queueTaskCreated,
  queueTaskDeleted,
  type AssignmentNotice,
  type ProjectTaskActor,
  type ProjectTaskStatusInfo,
  type WorkflowProvenance,
} from './projectTaskEvents';

export type { AssignmentNotice, ProjectTaskActor, WorkflowProvenance };

/**
 * The one writer of `project_tasks` and `task_checklist_items`. Web actions, REST, workflow actions, inbound webhooks
 * and side effects all write through here, so a task change is announced the same way wherever it came from
 * (server/src/test/unit/projectTaskWriteEntryPoints.contract.test.ts keeps it that way).
 *
 * Every function runs in the caller's transaction, which must be owned by `withTransaction` for the events to be
 * published on commit. Authentication, permissions and record authorization stay with the caller.
 */

export type ProjectTaskWriteErrorCode =
  | 'task_not_found'
  | 'phase_not_found'
  | 'status_not_in_phase'
  | 'has_time_entries'
  | 'checklist_item_not_found';

export class ProjectTaskWriteError extends Error {
  constructor(
    readonly code: ProjectTaskWriteErrorCode,
    message: string,
    /** Set with 'has_time_entries'. */
    readonly timeEntryCount?: number,
  ) {
    super(message);
    this.name = 'ProjectTaskWriteError';
  }
}

export type ProjectTaskPatch = Partial<Omit<IProjectTask, 'task_id' | 'tenant' | 'created_at' | 'updated_at' | 'start_date' | 'due_date'>> & {
  start_date?: Date | string | null;
  due_date?: Date | string | null;
};

export type NewProjectTask = Omit<ProjectTaskPatch, 'phase_id' | 'actual_hours' | 'project_status_mapping_id'> & {
  task_name: string;
  /** Null only where a template is applied to a workspace that has no task statuses at all. */
  project_status_mapping_id: string | null;
};

type WriteOptions = {
  /** Default 'publish'. */
  assignment?: AssignmentNotice;
  /** Skip the human-work guard for assignees the caller did not choose. Default false. */
  skipAssigneeGuard?: boolean;
  /** Skip the status-in-phase check when a whole column moves, so a task already out of scope cannot block it. */
  skipStatusCheck?: boolean;
};

type StatusMapping = ProjectTaskStatusInfo & { projectId: string | null; phaseId: string | null };

const NULLABLE_IDS = ['assigned_to', 'assigned_team_id', 'priority_id', 'service_id'];
const DATES = ['start_date', 'due_date'];

function table(trx: Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder<any, any> {
  return tenantDb(trx, tenant).table(name) as Knex.QueryBuilder<any, any>;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function normalizePatch(patch: object): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === '' && NULLABLE_IDS.includes(key)) normalized[key] = null;
    else if (DATES.includes(key) && typeof value === 'string') normalized[key] = value ? new Date(value) : null;
    else normalized[key] = value;
  }
  return normalized;
}

/** Stored values come back as Dates and, for bigint columns, as strings. */
function isSameValue(stored: unknown, next: unknown): boolean {
  if (stored == null || next == null) return stored == null && next == null;
  if (stored instanceof Date || next instanceof Date) {
    return new Date(stored as string | Date).getTime() === new Date(next as string | Date).getTime();
  }
  return String(stored) === String(next);
}

async function lockTasks(
  trx: Knex.Transaction,
  tenant: string,
  scope: (query: Knex.QueryBuilder<any, any>) => void,
): Promise<IProjectTask[]> {
  // Ordered so two writers that touch the same tasks lock them in the same order.
  return table(trx, tenant, 'project_tasks').where(scope).orderBy('task_id').forUpdate().select('*');
}

async function lockTask(trx: Knex.Transaction, tenant: string, taskId: string): Promise<IProjectTask> {
  const [task] = await lockTasks(trx, tenant, (query) => query.where('task_id', taskId));
  if (!task) throw new ProjectTaskWriteError('task_not_found', 'Task not found');
  return task;
}

async function loadProjectIdByPhase(trx: Knex.Transaction, tenant: string, phaseIds: string[]): Promise<Map<string, string>> {
  const phases: Array<{ phase_id: string; project_id: string }> = await table(trx, tenant, 'project_phases')
    .whereIn('phase_id', unique(phaseIds))
    .select('phase_id', 'project_id');
  return new Map(phases.map((phase) => [phase.phase_id, phase.project_id]));
}

async function loadStatusMappings(
  trx: Knex.Transaction,
  tenant: string,
  mappingIds: Array<string | null | undefined>,
): Promise<Map<string, StatusMapping>> {
  const ids = unique(mappingIds);
  if (ids.length === 0) return new Map();
  const db = tenantDb(trx, tenant);
  const query = db.table('project_status_mappings as psm') as Knex.QueryBuilder<any, any>;
  db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' });
  db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' });
  const rows = await query.whereIn('psm.project_status_mapping_id', ids).select(
    'psm.project_status_mapping_id',
    'psm.project_id',
    'psm.phase_id',
    trx.raw('COALESCE(psm.custom_name, s.name, ss.name, psm.project_status_mapping_id::text) as status_name'),
    trx.raw('COALESCE(s.is_closed, ss.is_closed, false) as is_closed'),
  );
  return new Map(
    rows.map((row: any) => [
      row.project_status_mapping_id,
      { projectId: row.project_id ?? null, phaseId: row.phase_id ?? null, name: row.status_name, isClosed: Boolean(row.is_closed) },
    ]),
  );
}

function statusInfo(mappings: Map<string, StatusMapping>, mappingId: string | null | undefined): ProjectTaskStatusInfo {
  return mappings.get(mappingId ?? '') ?? { name: mappingId || 'No status', isClosed: false };
}

/** A task may use its project's default statuses or its own phase's, never another project's or phase's. */
function assertStatusFitsPhase(
  mappings: Map<string, StatusMapping>,
  mappingId: string | null | undefined,
  projectId: string,
  phaseId: string,
): void {
  const mapping = mappings.get(mappingId ?? '');
  const fits = mapping && [null, projectId].includes(mapping.projectId) && [null, phaseId].includes(mapping.phaseId);
  if (!fits) {
    throw new ProjectTaskWriteError('status_not_in_phase', 'Target status not associated with task project');
  }
}

/** Assignment notices name the person who assigned; look the name up when the caller did not have it. */
async function withActorName(trx: Knex.Transaction, tenant: string, actor: ProjectTaskActor): Promise<ProjectTaskActor> {
  if (!actor || actor.name) return actor;
  const user = await table(trx, tenant, 'users').where('user_id', actor.userId).first('first_name', 'last_name');
  const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ');
  return name ? { ...actor, name } : actor;
}

async function nextWbsCode(trx: Knex.Transaction, tenant: string, phaseWbsCode: string): Promise<string> {
  const prefix = `${phaseWbsCode}.`;
  const codes: string[] = await table(trx, tenant, 'project_tasks').where('wbs_code', 'like', `${prefix}%`).pluck('wbs_code');
  const numbers = codes.map((code) => parseInt(code.slice(prefix.length), 10)).filter((n) => !Number.isNaN(n));
  return `${prefix}${numbers.length > 0 ? Math.max(...numbers) + 1 : 1}`;
}

/** Order key after the last card of a column; null when the column's keys need the ordering repair first. */
async function endOfColumnKey(
  trx: Knex.Transaction,
  tenant: string,
  phaseId: string,
  statusMappingId: string | null,
): Promise<string | null> {
  const last = await table(trx, tenant, 'project_tasks')
    .where({ phase_id: phaseId, project_status_mapping_id: statusMappingId })
    .whereNotNull('order_key')
    // Order keys sort by byte; a locale collation puts aZ after aa and would hand out aa again and again.
    .orderByRaw('order_key COLLATE "C" DESC')
    .first('order_key');
  try {
    return generateKeyBetween(last?.order_key ?? null, null);
  } catch {
    return null;
  }
}

/** Writes one patch to already locked rows and queues what changed on each. Rows it would not change are left alone. */
async function writeTaskRows(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  rows: IProjectTask[],
  patch: object,
  { assignment = 'publish', skipAssigneeGuard = false, skipStatusCheck = false }: WriteOptions = {},
): Promise<IProjectTask[]> {
  const values = normalizePatch(patch);
  const stale = rows.filter((row) =>
    Object.entries(values).some(([key, value]) => !isSameValue((row as unknown as Record<string, unknown>)[key], value)),
  );
  if (stale.length === 0) return rows;

  const assignee = values.assigned_to as string | null | undefined;
  if (assignee && !skipAssigneeGuard) {
    // Only where this write changes the assignee, so a legacy reference never blocks an unrelated edit.
    const reassigned = stale.filter((row) => row.assigned_to !== assignee);
    if (reassigned.length > 0) {
      await assertHumanWorkAssignee(trx, tenant, [assignee], reassigned.map((row) => ({ kind: 'project_task' as const, taskId: row.task_id })));
    }
  }

  const phaseIdAfter = (row: IProjectTask) => (values.phase_id as string | undefined) ?? row.phase_id;
  const mappingIdAfter = (row: IProjectTask) => (values.project_status_mapping_id as string | undefined) ?? row.project_status_mapping_id;
  const moved = stale.filter((row) => phaseIdAfter(row) !== row.phase_id || mappingIdAfter(row) !== row.project_status_mapping_id);
  const [projectIds, mappings] = await Promise.all([
    loadProjectIdByPhase(trx, tenant, stale.map(phaseIdAfter)),
    loadStatusMappings(trx, tenant, moved.flatMap((row) => [row.project_status_mapping_id, mappingIdAfter(row)])),
  ]);
  for (const row of stale) {
    if (!projectIds.has(phaseIdAfter(row))) throw new ProjectTaskWriteError('phase_not_found', 'Phase not found');
  }
  for (const row of skipStatusCheck ? [] : moved) {
    assertStatusFitsPhase(mappings, mappingIdAfter(row), projectIds.get(phaseIdAfter(row))!, phaseIdAfter(row));
  }

  const written: IProjectTask[] = await table(trx, tenant, 'project_tasks')
    .whereIn('task_id', stale.map((row) => row.task_id))
    .update({ ...values, updated_at: new Date() })
    .returning('*');
  const afterById = new Map(written.map((row) => [row.task_id, row]));

  const announcesAssignee = assignment === 'publish' && ('assigned_to' in values || 'assigned_team_id' in values);
  const eventActor = announcesAssignee ? await withActorName(trx, tenant, actor) : actor;
  for (const before of stale) {
    const after = afterById.get(before.task_id);
    if (!after) continue;
    queueTaskChanged(trx, tenant, {
      before,
      after,
      projectId: projectIds.get(after.phase_id)!,
      actor: eventActor,
      statusBefore: statusInfo(mappings, before.project_status_mapping_id),
      statusAfter: statusInfo(mappings, after.project_status_mapping_id),
      assignment,
    });
  }
  return rows.map((row) => afterById.get(row.task_id) ?? row);
}

/**
 * Inserts a task at the end of its column with the next WBS code of its phase. `beforeInsert` sees the complete row,
 * for callers that authorize the stored fields.
 */
export async function createProjectTask(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { phaseId, data }: { phaseId: string; data: NewProjectTask },
  options: WriteOptions & { beforeInsert?: (row: Record<string, unknown>) => Promise<void> | void } = {},
): Promise<IProjectTask> {
  const phase = await table(trx, tenant, 'project_phases').where('phase_id', phaseId).first('phase_id', 'project_id', 'wbs_code');
  if (!phase) throw new ProjectTaskWriteError('phase_not_found', 'Phase not found');

  const values = normalizePatch(data) as Partial<IProjectTask>;
  if (values.assigned_to && !options.skipAssigneeGuard) {
    await assertHumanWorkAssignee(trx, tenant, [values.assigned_to], { kind: 'project_phase', phaseId });
  }
  const mappings = await loadStatusMappings(trx, tenant, [data.project_status_mapping_id]);
  if (data.project_status_mapping_id) assertStatusFitsPhase(mappings, data.project_status_mapping_id, phase.project_id, phaseId);

  const now = new Date();
  const row: Record<string, unknown> = {
    ...values,
    task_id: uuidv4(),
    phase_id: phaseId,
    wbs_code: values.wbs_code || (await nextWbsCode(trx, tenant, phase.wbs_code)),
    order_key: values.order_key || (await endOfColumnKey(trx, tenant, phaseId, data.project_status_mapping_id)),
    task_type_key: values.task_type_key || 'task',
    service_id: values.service_id ?? null,
    actual_hours: 0,
    tenant,
    created_at: now,
    updated_at: now,
  };
  await options.beforeInsert?.(row);

  const [task] = (await table(trx, tenant, 'project_tasks').insert(row).returning('*')) as IProjectTask[];
  const assignment = options.assignment ?? 'publish';
  const announcesAssignee = assignment === 'publish' && Boolean(task.assigned_to || task.assigned_team_id);
  queueTaskCreated(trx, tenant, task, phase.project_id, announcesAssignee ? await withActorName(trx, tenant, actor) : actor, {
    status: statusInfo(mappings, task.project_status_mapping_id),
    assignment,
  });
  return task;
}

/** Applies the given columns. A patch that changes nothing writes nothing and announces nothing. */
export async function updateProjectTask(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { taskId, patch }: { taskId: string; patch: ProjectTaskPatch },
  options: WriteOptions = {},
): Promise<{ before: IProjectTask; task: IProjectTask }> {
  const before = await lockTask(trx, tenant, taskId);
  const [task] = await writeTaskRows(trx, tenant, actor, [before], patch, options);
  return { before, task };
}

type StatusMove = {
  taskId: string;
  statusMappingId: string;
  orderKey?: string | null;
  /** The legacy `status_id` column, which only workflow actions still keep. */
  statusId?: string | null;
  /** For callers that name a status, not a position: a card already in that column stays where it is. */
  keepPlace?: boolean;
};

/** Moves a card to a column. Without an order key it goes last, also in its own column, where only its position changes. */
export async function moveProjectTaskStatus(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { taskId, statusMappingId, orderKey, statusId, keepPlace }: StatusMove,
): Promise<{ before: IProjectTask; task: IProjectTask }> {
  const before = await lockTask(trx, tenant, taskId);
  if (keepPlace && before.project_status_mapping_id === statusMappingId) return { before, task: before };
  const [task] = await writeTaskRows(trx, tenant, actor, [before], {
    project_status_mapping_id: statusMappingId,
    order_key: orderKey || (await endOfColumnKey(trx, tenant, before.phase_id, statusMappingId)),
    status_id: statusId,
  });
  return { before, task };
}

/** Position only: nothing about the work changed, so nothing is announced. */
export async function reorderProjectTask(trx: Knex.Transaction, tenant: string, taskId: string, orderKey: string): Promise<void> {
  const before = await lockTask(trx, tenant, taskId);
  await writeTaskRows(trx, tenant, null, [before], { order_key: orderKey });
}

/** WBS renumbering inside one phase; nothing is announced. */
export async function reorderProjectTasksByWbs(
  trx: Knex.Transaction,
  tenant: string,
  tasks: Array<{ taskId: string; newWbsCode: string }>,
): Promise<void> {
  const rows = await lockTasks(trx, tenant, (query) => query.whereIn('task_id', tasks.map((task) => task.taskId)));
  if (rows.length !== tasks.length) throw new ProjectTaskWriteError('task_not_found', 'Some tasks not found');
  if (new Set(rows.map((row) => row.phase_id)).size > 1) throw new Error('All tasks must be in the same phase');
  for (const { taskId, newWbsCode } of tasks) {
    await writeTaskRows(trx, tenant, null, rows.filter((row) => row.task_id === taskId), { wbs_code: newWbsCode });
  }
}

/** Moves a task, with its ticket links, to a phase of the same or another project. */
export async function moveProjectTaskToPhase(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { phaseId, authorizeTicketLinkUpdates, ...move }: StatusMove & {
    phaseId: string;
    authorizeTicketLinkUpdates?: (ticketIds: string[]) => Promise<void>;
  },
): Promise<{ before: IProjectTask; task: IProjectTask }> {
  const { taskId, statusMappingId, orderKey, statusId } = move;
  const before = await lockTask(trx, tenant, taskId);
  if (before.phase_id === phaseId) return moveProjectTaskStatus(trx, tenant, actor, move);

  const phase = await table(trx, tenant, 'project_phases').where('phase_id', phaseId).first('project_id', 'wbs_code');
  if (!phase) throw new ProjectTaskWriteError('phase_not_found', 'Target phase not found');

  const ticketLinks = table(trx, tenant, 'project_ticket_links').where('task_id', taskId);
  if (authorizeTicketLinkUpdates) {
    // The task lock prevents new FK references, and the link locks stabilize the ticket IDs.
    const ticketIds = await ticketLinks.clone().orderBy('link_id').forUpdate().pluck<string[]>('ticket_id');
    await authorizeTicketLinkUpdates(ticketIds);
  }

  const [task] = await writeTaskRows(trx, tenant, actor, [before], {
    phase_id: phaseId,
    project_status_mapping_id: statusMappingId,
    wbs_code: await nextWbsCode(trx, tenant, phase.wbs_code),
    order_key: orderKey || (await endOfColumnKey(trx, tenant, phaseId, statusMappingId)),
    status_id: statusId,
  });
  await ticketLinks.update({ project_id: phase.project_id, phase_id: phaseId });
  await moveTaskLinksToProject(trx, tenant, [taskId], phase.project_id);
  return { before, task };
}

/** Sets the assigned user and team; null clears one, leaving it out keeps it. */
export async function assignProjectTask(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { taskId, userId, teamId }: { taskId: string; userId?: string | null; teamId?: string | null },
): Promise<{ before: IProjectTask; task: IProjectTask }> {
  return updateProjectTask(trx, tenant, actor, { taskId, patch: { assigned_to: userId, assigned_team_id: teamId } });
}

async function readDeletedSnapshots(trx: Knex.Transaction, tenant: string, taskIds: string[]): Promise<ProjectTaskDeletedSnapshot[]> {
  const db = tenantDb(trx, tenant);
  const query = db.table('project_tasks as pt') as Knex.QueryBuilder<any, any>;
  db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  db.tenantJoin(query, 'projects as p', 'pp.project_id', 'p.project_id', { rootTenantColumn: 'pp.tenant' });
  db.tenantJoin(query, 'clients as c', 'p.client_id', 'c.client_id', { type: 'left', rootTenantColumn: 'p.tenant' });
  db.tenantJoin(query, 'users as au', 'pt.assigned_to', 'au.user_id', { type: 'left' });
  db.tenantJoin(query, 'priorities as pr', 'pt.priority_id', 'pr.priority_id', { type: 'left' });
  const rows = await query.whereIn('pt.task_id', taskIds).orderBy('pt.task_id').select(
    'pt.*',
    'pp.phase_name',
    'p.project_id',
    'p.project_name',
    'p.client_id',
    'c.client_name',
    'au.first_name',
    'au.last_name',
    'pr.priority_name',
  );
  const mappings = await loadStatusMappings(trx, tenant, rows.map((row: any) => row.project_status_mapping_id));
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  const hours = (value: string | number | null) => (value == null ? null : Number(value));
  return rows.map((row: any) => ({
    taskId: row.task_id,
    taskName: row.task_name ?? null,
    description: row.description ?? null,
    wbsCode: row.wbs_code ?? null,
    projectId: row.project_id,
    projectName: row.project_name ?? null,
    clientId: row.client_id ?? null,
    clientName: row.client_name ?? null,
    phaseId: row.phase_id ?? null,
    phaseName: row.phase_name ?? null,
    statusId: row.project_status_mapping_id ?? null,
    statusName: mappings.get(row.project_status_mapping_id)?.name ?? null,
    isClosed: mappings.get(row.project_status_mapping_id)?.isClosed ?? false,
    assignedTo: row.assigned_to ?? null,
    assignedToName: [row.first_name, row.last_name].filter(Boolean).join(' ') || null,
    assignedTeamId: row.assigned_team_id ?? null,
    estimatedHours: hours(row.estimated_hours),
    actualHours: hours(row.actual_hours),
    startDate: iso(row.start_date),
    dueDate: iso(row.due_date),
    priorityId: row.priority_id ?? null,
    priorityName: row.priority_name ?? null,
  }));
}

/**
 * Deletes tasks with everything that hangs off them and announces each one. Refused while time is logged on any of
 * them. `beforeDelete` is for what this module cannot reach, such as returning staged stock.
 */
export async function deleteProjectTasks(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  taskIds: string[],
  options: {
    timeEntriesMessage?: (count: number) => string;
    beforeDelete?: (taskIds: string[]) => Promise<unknown>;
  } = {},
): Promise<number> {
  const rows = await lockTasks(trx, tenant, (query) => query.whereIn('task_id', taskIds));
  const ids = rows.map((row) => row.task_id);
  if (ids.length === 0) return 0;

  const timeEntries = await table(trx, tenant, 'time_entries')
    .where('work_item_type', 'project_task')
    .whereIn('work_item_id', ids)
    .count('* as count')
    .first();
  const timeEntryCount = Number(timeEntries?.count ?? 0);
  if (timeEntryCount > 0) {
    const message = options.timeEntriesMessage ?? ((count) => `Cannot delete task: ${count} associated time entries exist.`);
    throw new ProjectTaskWriteError('has_time_entries', message(timeEntryCount), timeEntryCount);
  }

  const snapshots = await readDeletedSnapshots(trx, tenant, ids);
  await options.beforeDelete?.(ids);

  await table(trx, tenant, 'project_task_dependencies')
    .where((query) => query.whereIn('predecessor_task_id', ids).orWhereIn('successor_task_id', ids))
    .del();
  const commentIds: string[] = await table(trx, tenant, 'project_task_comments').whereIn('task_id', ids).pluck('task_comment_id');
  if (commentIds.length > 0) {
    await table(trx, tenant, 'project_task_comment_reactions').whereIn('task_comment_id', commentIds).del();
    await table(trx, tenant, 'project_task_comments').whereIn('task_id', ids).del();
  }
  await table(trx, tenant, 'task_resources').whereIn('task_id', ids).del();
  await table(trx, tenant, 'task_checklist_items').whereIn('task_id', ids).del();
  await table(trx, tenant, 'project_ticket_links').whereIn('task_id', ids).del();
  await table(trx, tenant, 'ticket_entity_links').where('entity_type', 'project_task').whereIn('entity_id', ids).del();
  await table(trx, tenant, 'tag_mappings').where('tagged_type', 'project_task').whereIn('tagged_id', ids).del();
  await table(trx, tenant, 'project_tasks').whereIn('task_id', ids).del();

  for (const snapshot of snapshots) queueTaskDeleted(trx, tenant, snapshot, actor);
  return ids.length;
}

/** Follows a status column that was replaced: every task on an old mapping goes to its new one. */
export async function remapProjectTaskStatuses(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { phaseId }: { phaseId?: string },
  oldToNew: ReadonlyMap<string, string>,
): Promise<number> {
  if (oldToNew.size === 0) return 0;
  // Read before writing, so a task moved onto a mapping that is itself being replaced is not moved twice.
  const rows = await lockTasks(trx, tenant, (query) => {
    query.whereIn('project_status_mapping_id', [...oldToNew.keys()]);
    if (phaseId) query.where('phase_id', phaseId);
  });
  for (const [oldId, newId] of oldToNew) {
    await writeTaskRows(
      trx,
      tenant,
      actor,
      rows.filter((row) => row.project_status_mapping_id === oldId),
      { project_status_mapping_id: newId },
      { skipStatusCheck: true },
    );
  }
  return rows.length;
}

/** Side effects on tasks nobody edited directly (a deleted service, a removed user, a logged timer). */
export async function applySystemTaskPatch(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  scope: { taskId: string } | { serviceId: string },
  patch: ProjectTaskPatch,
  options: WriteOptions = {},
): Promise<number> {
  const rows = await lockTasks(trx, tenant, (query) =>
    'taskId' in scope ? query.where('task_id', scope.taskId) : query.where('service_id', scope.serviceId),
  );
  await writeTaskRows(trx, tenant, actor, rows, patch, options);
  return rows.length;
}

export type ProjectTaskChecklistItemPatch = Partial<Pick<ITaskChecklistItem, 'item_name' | 'description' | 'assigned_to' | 'completed' | 'order_number'>> & {
  due_date?: Date | string | null;
};

export type NewProjectTaskChecklistItem = ProjectTaskChecklistItemPatch & { item_name: string };

const CHECKLIST_COLUMNS = ['item_name', 'description', 'assigned_to', 'completed', 'due_date', 'order_number'];

/** The columns a caller may write; ids, tenant and timestamps on the input are ignored. */
function checklistValues(input: ProjectTaskChecklistItemPatch): Record<string, unknown> {
  return Object.fromEntries(Object.entries(normalizePatch(input)).filter(([key]) => CHECKLIST_COLUMNS.includes(key)));
}

async function insertChecklistItems(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string,
  items: NewProjectTaskChecklistItem[],
): Promise<ITaskChecklistItem[]> {
  if (items.length === 0) return [];
  const now = new Date();
  const rows = items.map((item) => ({
    completed: false,
    ...checklistValues(item),
    checklist_item_id: uuidv4(),
    task_id: taskId,
    tenant,
    created_at: now,
    updated_at: now,
  }));
  const inserted: ITaskChecklistItem[] = await table(trx, tenant, 'task_checklist_items').insert(rows).returning('*');
  const byId = new Map(inserted.map((row) => [row.checklist_item_id, row]));
  return rows.map((row) => byId.get(row.checklist_item_id)!);
}

/** Writes the columns that differ. Returns the row it was given when none does. */
async function patchChecklistItem(
  trx: Knex.Transaction,
  tenant: string,
  before: ITaskChecklistItem,
  patch: ProjectTaskChecklistItemPatch,
): Promise<ITaskChecklistItem> {
  const values = Object.fromEntries(Object.entries(checklistValues(patch))
    .filter(([key, value]) => !isSameValue((before as unknown as Record<string, unknown>)[key], value)));
  if (Object.keys(values).length === 0) return before;
  const [after] = await table(trx, tenant, 'task_checklist_items')
    .where('checklist_item_id', before.checklist_item_id)
    .update({ ...values, updated_at: new Date() })
    .returning('*');
  return after;
}

async function announceChecklist(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  task: IProjectTask,
  changes: Partial<ProjectTaskChecklistChanges>,
): Promise<void> {
  const projectIds = await loadProjectIdByPhase(trx, tenant, [task.phase_id]);
  queueTaskChecklistChanged(trx, tenant, task, projectIds.get(task.phase_id)!, actor, {
    added: [], changed: [], completed: [], removed: [], ...changes,
  });
}

/** Which item; with `taskId` it must be on that task. */
type ChecklistItemRef = { itemId: string; taskId?: string };

/** Locks the item's task, so writers of one checklist take turns, and reads the item under that lock. */
async function lockChecklistItem(
  trx: Knex.Transaction,
  tenant: string,
  { itemId, taskId }: ChecklistItemRef,
): Promise<{ task: IProjectTask; item: ITaskChecklistItem }> {
  const find = (): Promise<ITaskChecklistItem | undefined> => table(trx, tenant, 'task_checklist_items')
    .where({ checklist_item_id: itemId, ...(taskId ? { task_id: taskId } : {}) })
    .first();
  const seen = await find();
  const task = seen && (await lockTask(trx, tenant, seen.task_id));
  const item = task && (await find());
  if (!task || !item) throw new ProjectTaskWriteError('checklist_item_not_found', 'Checklist item not found');
  return { task, item };
}

/**
 * Makes `items` the task's checklist. An item that names a row of this task keeps that row and its id, and is written
 * only where it differs. Any other id (a form's temporary one, a row deleted meanwhile, another task's) is a new item.
 */
export async function saveProjectTaskChecklist(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { taskId, items }: { taskId: string; items: Array<NewProjectTaskChecklistItem & { checklist_item_id?: string }> },
): Promise<void> {
  const task = await lockTask(trx, tenant, taskId);
  const stored: ITaskChecklistItem[] = await table(trx, tenant, 'task_checklist_items').where('task_id', taskId).select('*');
  const unmatched = new Map(stored.map((row) => [row.checklist_item_id, row]));

  const fresh: NewProjectTaskChecklistItem[] = [];
  const changed: string[] = [];
  const completed: string[] = [];
  for (const item of items) {
    const before = unmatched.get(item.checklist_item_id ?? '');
    if (!before) {
      fresh.push(item);
      continue;
    }
    unmatched.delete(before.checklist_item_id);
    const after = await patchChecklistItem(trx, tenant, before, item);
    if (after === before) continue;
    changed.push(after.checklist_item_id);
    if (after.completed && !before.completed) completed.push(after.checklist_item_id);
  }

  const removed = [...unmatched.keys()];
  if (removed.length > 0) await table(trx, tenant, 'task_checklist_items').whereIn('checklist_item_id', removed).del();
  const added = await insertChecklistItems(trx, tenant, taskId, fresh);
  await announceChecklist(trx, tenant, actor, task, { added: added.map((row) => row.checklist_item_id), changed, completed, removed });
}

/** Adds items to a task's checklist, announced together. */
export async function addProjectTaskChecklistItems(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { taskId, items }: { taskId: string; items: NewProjectTaskChecklistItem[] },
): Promise<ITaskChecklistItem[]> {
  if (items.length === 0) return [];
  const task = await lockTask(trx, tenant, taskId);
  const added = await insertChecklistItems(trx, tenant, taskId, items);
  await announceChecklist(trx, tenant, actor, task, { added: added.map((row) => row.checklist_item_id) });
  return added;
}

/** A patch that changes nothing writes nothing and announces nothing. */
export async function updateProjectTaskChecklistItem(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  { patch, ...ref }: ChecklistItemRef & { patch: ProjectTaskChecklistItemPatch },
): Promise<ITaskChecklistItem> {
  const { task, item: before } = await lockChecklistItem(trx, tenant, ref);
  const after = await patchChecklistItem(trx, tenant, before, patch);
  if (after !== before) {
    await announceChecklist(trx, tenant, actor, task, { changed: [ref.itemId], completed: after.completed && !before.completed ? [ref.itemId] : [] });
  }
  return after;
}

export async function deleteProjectTaskChecklistItem(
  trx: Knex.Transaction,
  tenant: string,
  actor: ProjectTaskActor,
  ref: ChecklistItemRef,
): Promise<void> {
  const { task } = await lockChecklistItem(trx, tenant, ref);
  await table(trx, tenant, 'task_checklist_items').where('checklist_item_id', ref.itemId).del();
  await announceChecklist(trx, tenant, actor, task, { removed: [ref.itemId] });
}
