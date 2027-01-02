/**
 * Whether a caller may see or change the tags of projects and project tasks. Both follow the project's record
 * decision and the tag relation's visibility, on top of whatever tag permissions the surface itself asks.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import { createProjectActionDecider } from './projectReadAuthorization';
import { projectReadableRecord } from './recordProjection';
import {
  isProjectChildFieldRedacted,
  isProjectFieldRedacted,
  isProjectTaskFieldReadable,
  projectTaskRelationRows,
} from './projectTaskRelationVisibility';

/** The tagged kinds decided here. Every other kind passes through untouched. */
export const PROJECT_TAGGED_TYPES = ['project', 'project_task'] as const;
export type ProjectTaggedType = typeof PROJECT_TAGGED_TYPES[number];

export function isProjectTaggedType(taggedType: string): taggedType is ProjectTaggedType {
  return (PROJECT_TAGGED_TYPES as readonly string[]).includes(taggedType);
}

/**
 * - `missing`: no such record.
 * - `unreadable`: the caller may not read the record.
 * - `hidden`: the caller reads the record, and a rule hides its tags.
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
/** Keyed by the tagged record's lowercased ID. */
type Owners = ReadonlyMap<string, { projectId: string }>;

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

const PROJECT_TAG_IDENTIFIERS = ['mapping_id', 'tag_id', 'tag_text', 'tagged_id'] as const;

/** The counterpart of `areTaskTagsVisible` for a project's own tags, which no task rule bears on. */
function areProjectTagsVisible(redactedFields: readonly string[]): boolean {
  return !isProjectChildFieldRedacted(redactedFields, 'tag_mappings', 'tags')
    && !['tags', 'tag_mappings', 'tag_mapping'].some((name) => isProjectFieldRedacted(redactedFields, name))
    && !PROJECT_TAG_IDENTIFIERS.some((field) => isProjectChildFieldRedacted(redactedFields, 'tag_mappings', field));
}

const TAGS_VISIBLE: Record<ProjectTaggedType, (redactedFields: readonly string[]) => boolean> = {
  project: areProjectTagsVisible,
  project_task: areTaskTagsVisible,
};

/** A project's tag rows as its redactions let them be seen. */
export function projectOwnTagRows<T extends object>(rows: readonly T[], redactedFields: readonly string[]): T[] {
  if (redactedFields.length === 0) return rows as T[];
  if (!areProjectTagsVisible(redactedFields)) return [];
  return rows.map((row) => Object.fromEntries(Object.entries(row)
    .filter(([field]) => !isProjectChildFieldRedacted(redactedFields, 'tag_mappings', field))) as T);
}

async function readProjectOwners(
  conn: Knex | Knex.Transaction,
  tenant: string,
  projectIds: readonly string[],
): Promise<Map<string, { projectId: string }>> {
  const ids = distinctSorted(projectIds).filter((id) => UUID.test(id));
  if (ids.length === 0) return new Map();
  const rows: Array<{ project_id: string }> = await tenantDb(conn, tenant).table('projects')
    .whereRaw('project_id = ANY(?::uuid[])', [ids])
    .select('project_id');
  return new Map(rows.map((row) => [row.project_id.toLowerCase(), { projectId: row.project_id }]));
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
  taggedType: ProjectTaggedType,
  owners: Owners,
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
  // The write permission: `project:update`, or for a task's tags `project_task:update` for a governed seat.
  const canUpdate = write && await hasPermission('project', 'update');
  const canUpdateAsSeat = write && !canUpdate && taggedType === 'project_task'
    && await hasPermission('project_task', 'update');
  const areVisible = TAGS_VISIBLE[taggedType];

  const byProject = new Map<string, ProjectTaskTagDecision>();
  for (const project of projects) {
    const decide = async (): Promise<ProjectTaskTagDecision> => {
      const unreadable: ProjectTaskTagDecision = { access: 'unreadable', redactedFields: [] };
      if (!canRead) return unreadable;
      const read = await decideRead(project);
      const readFields = read.redactedFields;
      if (!read.allowed || !projectReadableRecord('project', project, readFields)
        || (taggedType === 'project_task' && !isProjectTaskFieldReadable(readFields, 'task_id'))) return unreadable;
      if (!areVisible(readFields)) return { access: 'hidden', redactedFields: readFields };
      if (!decideUpdate) return { access: 'readable', redactedFields: readFields };

      const update = await decideUpdate(project);
      const fields = [...new Set([...readFields, ...update.redactedFields])];
      if (!update.allowed || !projectReadableRecord('project', project, fields)
        || !(canUpdate || (canUpdateAsSeat && update.governed))) {
        return { access: 'readable', redactedFields: fields };
      }
      return { access: areVisible(fields) ? 'writable' : 'hidden', redactedFields: fields };
    };
    byProject.set(String(project.project_id).toLowerCase(), await decide());
  }

  for (const [taggedId, owner] of owners) {
    const decision = byProject.get(owner.projectId.toLowerCase());
    if (decision) decisions.set(taggedId, decision);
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

/** What the caller may see of each record's tags. Keys are lowercased record IDs. */
export async function decideProjectTagReads(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  taggedType: ProjectTaggedType,
  taggedIds: readonly string[],
): Promise<Map<string, ProjectTaskTagDecision>> {
  const readOwners = taggedType === 'project' ? readProjectOwners : readTaskOwners;
  const owners = await readOwners(conn, principal.tenant, taggedIds);
  return answerEvery(taggedIds, await decideOwners(conn, principal, taggedType, owners, false));
}

/**
 * The tag rows the caller may see, with hidden fields removed, in the order given. Rows tagging anything other than
 * a project or a project task pass through.
 */
export async function visibleProjectTagRows<T extends { tagged_id: string; tagged_type: string }>(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  rows: readonly T[],
): Promise<T[]> {
  const decisions: Partial<Record<ProjectTaggedType, Map<string, ProjectTaskTagDecision>>> = {};
  for (const taggedType of PROJECT_TAGGED_TYPES) {
    const ids = rows.filter((row) => row.tagged_type === taggedType).map((row) => row.tagged_id);
    if (ids.length > 0) decisions[taggedType] = await decideProjectTagReads(conn, principal, taggedType, ids);
  }
  return rows.flatMap((row) => {
    if (!isProjectTaggedType(row.tagged_type)) return [row];
    const decision = decisions[row.tagged_type]?.get(row.tagged_id.toLowerCase());
    if (decision?.access !== 'readable') return [];
    return row.tagged_type === 'project'
      ? projectOwnTagRows([row], decision.redactedFields)
      : projectTaskRelationRows([row], decision.redactedFields, 'tag_mappings');
  });
}

/**
 * The projects and tasks whose tags the caller may see, among those carrying a tag (or one of `definitionIds`), as
 * lowercased IDs. For filtering in SQL, before anything is grouped, counted or limited.
 */
export async function readableProjectTaggedIds(
  conn: Knex | Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  definitionIds?: readonly string[],
): Promise<string[]> {
  const query = tenantDb(conn, principal.tenant).table('tag_mappings').whereIn('tagged_type', [...PROJECT_TAGGED_TYPES]);
  if (definitionIds) query.whereIn('tag_id', [...definitionIds]);
  const tagged: Array<{ tagged_id: string; tagged_type: ProjectTaggedType }> = await query
    .distinct('tagged_id', 'tagged_type');
  const readable: string[] = [];
  for (const taggedType of PROJECT_TAGGED_TYPES) {
    const ids = tagged.filter((row) => row.tagged_type === taggedType).map((row) => row.tagged_id);
    const decisions = await decideProjectTagReads(conn, principal, taggedType, ids);
    readable.push(...[...decisions].flatMap(([id, decision]) => decision.access === 'readable' ? [id] : []));
  }
  return readable;
}

export interface ProjectTagWriteTargets {
  projectIds?: readonly string[];
  taskIds?: readonly string[];
}

export interface ProjectTagWriteDecisions {
  projects: Map<string, ProjectTaskTagDecision>;
  tasks: Map<string, ProjectTaskTagDecision>;
}

/**
 * The write decision for each record, made under row locks held until the transaction ends. Locks follow the order
 * every project writer uses: projects, then phases, then tasks, sorted by ID within each level, so one call names
 * everything it will write. A task that left its project while the lock was awaited answers `missing`, even when
 * this call also holds its new project.
 */
export async function lockProjectTagWrites(
  trx: Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  { projectIds = [], taskIds = [] }: ProjectTagWriteTargets,
): Promise<ProjectTagWriteDecisions> {
  const db = tenantDb(trx, principal.tenant);
  const initial = await readTaskOwners(trx, principal.tenant, taskIds);
  const tagged = await readProjectOwners(trx, principal.tenant, projectIds);
  const lockedProjects = new Set<string>();
  for (const projectId of distinctSorted([...initial.values(), ...tagged.values()].map((owner) => owner.projectId))) {
    if (await db.table('projects').where({ project_id: projectId }).forUpdate().first('project_id')) {
      lockedProjects.add(projectId);
    }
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
  const held = new Map([...tagged].filter(([projectId]) => lockedProjects.has(projectId)));

  return {
    projects: answerEvery(projectIds, await decideOwners(trx, principal, 'project', held, true)),
    tasks: answerEvery(taskIds, await decideOwners(trx, principal, 'project_task', owned, true)),
  };
}

/**
 * Decides a change to a whole tag definition that takes it off every record using it: true only when the caller may
 * write every one of those records. Locks their owners, then the definition, which holds off new mappings; a
 * record that started using the definition in between refuses the change. A mapping whose record no longer exists
 * protects nothing and does not count.
 */
export async function lockProjectTagDefinition(
  trx: Knex.Transaction,
  principal: ProjectTaskTagPrincipal,
  taggedType: ProjectTaggedType,
  definitionId: string,
): Promise<boolean> {
  const db = tenantDb(trx, principal.tenant);
  const usedBy = async () => distinctSorted((await db.table('tag_mappings')
    .where({ tag_id: definitionId, tagged_type: taggedType })
    .select('tagged_id') as Array<{ tagged_id: string }>).map((row) => row.tagged_id));

  const taggedIds = await usedBy();
  const locked = await lockProjectTagWrites(trx, principal,
    taggedType === 'project' ? { projectIds: taggedIds } : { taskIds: taggedIds });
  const decisions = taggedType === 'project' ? locked.projects : locked.tasks;
  await db.table('tag_definitions').where({ tag_id: definitionId }).forUpdate().first('tag_id');
  const added = (await usedBy()).filter((id) => !decisions.has(id));
  if (added.length > 0) return false;

  const refused = [...decisions].filter(([, decision]) => decision.access !== 'writable');
  if (refused.length === 0) return true;
  if (refused.some(([, decision]) => decision.access !== 'missing')) return false;
  const readOwners = taggedType === 'project' ? readProjectOwners : readTaskOwners;
  return (await readOwners(trx, principal.tenant, refused.map(([taggedId]) => taggedId))).size === 0;
}
