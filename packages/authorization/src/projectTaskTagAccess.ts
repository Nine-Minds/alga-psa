/**
 * Whether a caller may see or change the tags of project tasks. A task's tags follow its project's record
 * decision and the tag relation's visibility, on top of whatever tag permissions the surface itself asks.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import { createProjectActionDecider } from './projectReadAuthorization';
import { projectReadableRecord } from './recordProjection';
import {
  isProjectChildFieldRedacted,
  isProjectTaskFieldReadable,
  projectTaskRelationRows,
} from './projectTaskRelationVisibility';

/**
 * - `missing`: no such task.
 * - `unreadable`: the caller may not read the task.
 * - `hidden`: the caller reads the task, and a rule hides its tags.
 * - `readable`: the tags are visible. From a write check it also means the caller may not change them.
 * - `writable`: only a write check answers this.
 */
export type ProjectTaskTagAccess = 'missing' | 'unreadable' | 'hidden' | 'readable' | 'writable';

export interface ProjectTaskTagPrincipal {
  tenant: string;
  user: IUser;
  apiKeyId?: string | null;
  hasPermission(resource: string, action: string): Promise<boolean>;
}

export interface ProjectTaskTagDecision {
  access: ProjectTaskTagAccess;
  /** What the caller's decisions hide on the owning project, for projecting the tag rows. */
  redactedFields: string[];
}

interface TaskOwner { taskId: string; phaseId: string; projectId: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const distinctSorted = (ids: readonly string[]) => [...new Set(ids.map((id) => id.toLowerCase()))].sort();

/** A tag without its text or its record is not a tag, so hiding either hides the relation. */
function areTaskTagsVisible(redactedFields: readonly string[]): boolean {
  if (isProjectChildFieldRedacted(redactedFields, 'tag_mappings', 'tags')) return false;
  const [probe] = projectTaskRelationRows(
    [{ mapping_id: '', tag_id: '', tag_text: '', tagged_id: '' }], redactedFields, 'tag_mappings',
  );
  return probe !== undefined && 'tag_text' in probe && 'tagged_id' in probe;
}

async function readTaskOwners(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taskIds: readonly string[],
): Promise<Map<string, TaskOwner>> {
  const ids = distinctSorted(taskIds).filter((id) => UUID.test(id));
  if (ids.length === 0) return new Map();
  const db = tenantDb(conn, tenant);
  const query = db.table('project_tasks as pt');
  db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  const rows: Array<{ task_id: string; phase_id: string; project_id: string }> = await query
    // One bound array: a list or search asks about every tagged task at once.
    .whereRaw('pt.task_id = ANY(?::uuid[])', [ids])
    .select('pt.task_id', 'pt.phase_id', 'pp.project_id');
  return new Map(rows.map((row) => [row.task_id.toLowerCase(), {
    taskId: row.task_id, phaseId: row.phase_id, projectId: row.project_id,
  }]));
}

/** One decision per distinct project, however many of its tasks are asked about. */
async function decideOwners(
  conn: Knex | Knex.Transaction,
  { tenant, user, apiKeyId, hasPermission }: ProjectTaskTagPrincipal,
  owners: ReadonlyMap<string, TaskOwner>,
  write: boolean,
): Promise<Map<string, ProjectTaskTagDecision>> {
  const decisions = new Map<string, ProjectTaskTagDecision>();
  if (owners.size === 0) return decisions;

  const projectIds = distinctSorted([...owners.values()].map((owner) => owner.projectId));
  const projects: Array<Record<string, any>> = await tenantDb(conn, tenant).table('projects')
    .whereIn('project_id', projectIds).select('*');
  const canRead = await hasPermission('project', 'read');
  const decideRead = await createProjectActionDecider(conn, tenant, user, 'read', apiKeyId);
  const decideUpdate = write ? await createProjectActionDecider(conn, tenant, user, 'update', apiKeyId) : null;
  // The task write permission: `project:update`, or `project_task:update` for a seat a resolver governs.
  const canUpdate = write && await hasPermission('project', 'update');
  const canUpdateAsSeat = write && !canUpdate && await hasPermission('project_task', 'update');

  const byProject = new Map<string, ProjectTaskTagDecision>();
  for (const project of projects) {
    const decide = async (): Promise<ProjectTaskTagDecision> => {
      const unreadable: ProjectTaskTagDecision = { access: 'unreadable', redactedFields: [] };
      if (!canRead) return unreadable;
      const read = await decideRead(project);
      const readFields = read.redactedFields;
      if (!read.allowed || !projectReadableRecord('project', project, readFields)
        || !isProjectTaskFieldReadable(readFields, 'task_id')) return unreadable;
      if (!areTaskTagsVisible(readFields)) return { access: 'hidden', redactedFields: readFields };
      if (!decideUpdate) return { access: 'readable', redactedFields: readFields };

      const update = await decideUpdate(project);
      const fields = [...new Set([...readFields, ...update.redactedFields])];
      if (!update.allowed || !projectReadableRecord('project', project, fields)
        || !(canUpdate || (canUpdateAsSeat && update.governed))) {
        return { access: 'readable', redactedFields: fields };
      }
      return { access: areTaskTagsVisible(fields) ? 'writable' : 'hidden', redactedFields: fields };
    };
    byProject.set(String(project.project_id).toLowerCase(), await decide());
  }

  for (const [taskId, owner] of owners) {
    const decision = byProject.get(owner.projectId.toLowerCase());
    if (decision) decisions.set(taskId, decision);
  }
  return decisions;
}

function answerEvery(
  taskIds: readonly string[],
  decisions: ReadonlyMap<string, ProjectTaskTagDecision>,
): Map<string, ProjectTaskTagDecision> {
  return new Map(distinctSorted(taskIds).map((id) => [
    id, decisions.get(id) ?? { access: 'missing' as const, redactedFields: [] },
  ]));
}

/** What the caller may see of each task's tags. Keys are lowercased task IDs. */
export async function decideProjectTaskTagReads(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  taskIds: readonly string[],
): Promise<Map<string, ProjectTaskTagDecision>> {
  const owners = await readTaskOwners(conn, principal.tenant, taskIds);
  return answerEvery(taskIds, await decideOwners(conn, principal, owners, false));
}

/** The tag rows of project tasks the caller may see, with hidden fields removed. */
export async function visibleProjectTaskTagRows<T extends { tagged_id: string }>(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  rows: readonly T[],
): Promise<T[]> {
  if (rows.length === 0) return [];
  const decisions = await decideProjectTaskTagReads(conn, principal, rows.map((row) => row.tagged_id));
  return rows.flatMap((row) => {
    const decision = decisions.get(row.tagged_id.toLowerCase());
    return decision?.access === 'readable'
      ? projectTaskRelationRows([row], decision.redactedFields, 'tag_mappings')
      : [];
  });
}

/**
 * The tasks whose tags the caller may see, among those carrying a tag (or one of `definitionIds`), as lowercased
 * IDs. For filtering in SQL, before anything is grouped, counted or limited.
 */
export async function readableTaggedTaskIds(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  definitionIds?: readonly string[],
): Promise<string[]> {
  const query = tenantDb(conn, principal.tenant).table('tag_mappings').where('tagged_type', 'project_task');
  if (definitionIds) query.whereIn('tag_id', [...definitionIds]);
  const tagged: Array<{ tagged_id: string }> = await query.distinct('tagged_id');
  const decisions = await decideProjectTaskTagReads(conn, principal, tagged.map((row) => row.tagged_id));
  return [...decisions].flatMap(([taskId, decision]) => decision.access === 'readable' ? [taskId] : []);
}

/**
 * The write decision for each task, made under row locks held until the transaction ends. Locks follow the order
 * every project writer uses: projects, then phases, then tasks, sorted by ID within each level. A task that left
 * its project while the lock was awaited answers `missing`, even when this call also holds its new project.
 */
export async function lockProjectTaskTagWrites(
  trx: Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  taskIds: readonly string[],
): Promise<Map<string, ProjectTaskTagDecision>> {
  const db = tenantDb(trx, principal.tenant);
  const initial = await readTaskOwners(trx, principal.tenant, taskIds);
  for (const projectId of distinctSorted([...initial.values()].map((owner) => owner.projectId))) {
    await db.table('projects').where({ project_id: projectId }).forUpdate().first('project_id');
  }

  const current = await readTaskOwners(trx, principal.tenant, taskIds);
  const owned = new Map([...current].filter(([taskId, owner]) => initial.get(taskId)?.projectId === owner.projectId));

  const phases = new Map([...owned.values()].map((owner) => [owner.phaseId, owner.projectId]));
  const lockedPhases = new Set<string>();
  for (const [phaseId, projectId] of [...phases].sort(([a], [b]) => a.localeCompare(b))) {
    if (await db.table('project_phases').where({ phase_id: phaseId, project_id: projectId }).forUpdate().first('phase_id')) {
      lockedPhases.add(phaseId);
    }
  }
  for (const [taskId, { phaseId }] of [...owned].sort(([a], [b]) => a.localeCompare(b))) {
    const locked = lockedPhases.has(phaseId)
      && await db.table('project_tasks').where({ task_id: taskId, phase_id: phaseId }).forUpdate().first('task_id');
    if (!locked) owned.delete(taskId);
  }

  return answerEvery(taskIds, await decideOwners(trx, principal, owned, true));
}

/**
 * Decides a change to a whole tag definition that takes it off every task using it: true only when the caller may
 * write every one of those tasks. Locks the tasks' owners, then the definition, which holds off new mappings; a
 * task that started using the definition in between refuses the change. A mapping whose task no longer exists
 * protects nothing and does not count.
 */
export async function lockProjectTaskTagDefinition(
  trx: Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  definitionId: string,
): Promise<boolean> {
  const db = tenantDb(trx, principal.tenant);
  const usedBy = async () => distinctSorted((await db.table('tag_mappings')
    .where({ tag_id: definitionId, tagged_type: 'project_task' })
    .select('tagged_id') as Array<{ tagged_id: string }>).map((row) => row.tagged_id));

  const taskIds = await usedBy();
  const decisions = await lockProjectTaskTagWrites(trx, principal, taskIds);
  await db.table('tag_definitions').where({ tag_id: definitionId }).forUpdate().first('tag_id');
  const added = (await usedBy()).filter((id) => !decisions.has(id));
  if (added.length > 0) return false;

  const refused = [...decisions].filter(([, decision]) => decision.access !== 'writable');
  if (refused.length === 0) return true;
  if (refused.some(([, decision]) => decision.access !== 'missing')) return false;
  return (await readTaskOwners(trx, principal.tenant, refused.map(([taskId]) => taskId))).size === 0;
}
