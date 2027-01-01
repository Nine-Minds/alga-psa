'use server';

import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { areProjectExternalLinksReadable } from '@alga-psa/authorization/recordProjectionDescriptors';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  EXTERNAL_LINK_IDENTITY_RELATIONSHIPS,
  TASK_LINK_ENTITY_TYPES,
  isMspPrincipalUserType,
  toExternalSystemOptions,
  type ExternalSystemOption,
  type IExternalEntityLink,
  type ITenantExternalSystem,
  type IUserWithRoles,
  type TaskLinkEntityType,
} from '@alga-psa/types';
import {
  ExternalLinkValidationError,
  applyExternalLinkUpdate,
  deleteExternalLinkRow,
  findLinksByExternalRecord,
  insertExternalLink,
  isExternalLinkChanged,
  loadTenantExternalSystems,
  lockExternalLink,
  normalizeLinkEntityType,
  prepareExternalLinkFor,
  selectReadableLinks,
  toExternalLinkView,
  type ExternalLinkFields,
  type ExternalLinkView,
  type LinkOwnerTarget,
  type UpdateExternalLinkPatch,
} from '@alga-psa/shared/services/externalLinks/externalLinkPersistence';
import { queueExternalLinkEvent } from '@alga-psa/shared/services/externalLinks/externalLinkLifecycle';
import ProjectModel from '../../models/project';
import { assertProjectMutationAllowed, createProjectReadAuthorizer } from '../../lib/projectReadAuthorization';
import { withTaskCommentAccess, withTaskCommentBatchReadAccess } from '../../lib/taskComments/taskCommentAuthorization';
import { toTaskLinkChips, type TaskLinkChip } from '../../lib/taskLinkChips';
import { projectExternalLinkErrorFrom, type ProjectExternalLinkActionError } from './externalLinkErrors';

/**
 * External system links of projects and project tasks.
 *
 * MSP staff and the tenant's own service principals only. Reading needs `project:read` and the project's
 * record-level read decision, changing `project:update` and its update decision; a task link answers to the
 * task's project. A link on a task comment also needs access to the comment. Events go out after commit.
 */

type ProjectLinkEntityType = 'project' | TaskLinkEntityType;

export interface IProjectExternalLinkView extends ExternalLinkView {
  entity_type: ProjectLinkEntityType;
  project_id: string;
  task_id: string | null;
}

export type ProjectExternalLinkInput = Omit<ExternalLinkFields, 'portal_visible'>;
export type AddProjectExternalLinkInput = ProjectExternalLinkInput & { project_id: string };
/** Without an entity type the link is on the task itself. */
export type AddTaskExternalLinkInput = ProjectExternalLinkInput & {
  task_id: string;
  entity_type?: TaskLinkEntityType;
  comment_id?: string | null;
};
export type UpdateProjectExternalLinkPatch = Omit<UpdateExternalLinkPatch, 'portal_visible'>;

export interface ExternalLinkLookupInput {
  system: string;
  external_id: string;
  external_parent_id?: string | null;
  realm?: string | null;
}

export interface ProjectExternalLinkMatch {
  project_id: string;
  link: IProjectExternalLinkView;
}

export interface TaskExternalLinkMatch {
  project_id: string;
  task_id: string;
  link: IProjectExternalLinkView;
}

/** The record exists on several sites, each linked to its own project or task; the caller has to name the site. */
export interface AmbiguousProjectExternalLink<Match> {
  ambiguous: true;
  candidates: Match[];
}

type ProjectLinkRow = IExternalEntityLink & { entity_type: ProjectLinkEntityType; project_id: string };

/** The read policy hides link values from this caller. Reads answer as if there were no links. */
const LINKS_HIDDEN = new Error('External links are hidden by the read policy');

async function assertLinkPermission(user: IUserWithRoles, action: 'read' | 'update'): Promise<void> {
  // Client users can hold project permissions too, so the permission alone is not enough.
  if (!isMspPrincipalUserType(user?.user_type)) {
    throw new Error('Permission denied: external link actions are internal-only');
  }
  if (!(await hasPermission(user, 'project', action))) {
    throw new Error(`Permission denied: Cannot ${action} project links`);
  }
}

/** Throws unless the caller may read the project; LINKS_HIDDEN when they may, but not its links. */
async function assertLinksReadable(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, projectId: string,
): Promise<void> {
  const project = await ProjectModel.getById(trx, tenant, projectId);
  if (!project) throw new ExternalLinkValidationError('project_not_found', 'Project not found');
  const decision = await (await createProjectReadAuthorizer(trx, tenant, user))(project);
  if (!decision.allowed) throw new Error('Permission denied: Cannot read project');
  if (decision.governed || !areProjectExternalLinksReadable(decision.redactedFields)) throw LINKS_HIDDEN;
}

async function assertLinksWritable(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, projectId: string,
): Promise<void> {
  try {
    await assertLinksReadable(user, trx, tenant, projectId);
  } catch (error) {
    // The response to a write carries the link, so a hidden link cannot be written either.
    if (error === LINKS_HIDDEN) throw new Error('Permission denied: Cannot access project links');
    throw error;
  }
  await assertProjectMutationAllowed(trx, tenant, user, projectId, 'update');
}

/** Deleting a comment keeps its links, which are then judged as links of the task, so they can still be removed. */
async function filterExistingComments(trx: Knex.Transaction, tenant: string, commentIds: string[]): Promise<string[]> {
  return tenantDb(trx, tenant).table('project_task_comments').whereIn('task_comment_id', commentIds).pluck('task_comment_id');
}

async function assertCommentAccess(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, commentId: string,
): Promise<void> {
  if ((await filterExistingComments(trx, tenant, [commentId])).length === 0) return;
  try {
    await withTaskCommentAccess(trx, tenant, user, { taskCommentId: commentId }, 'read', async () => undefined);
  } catch (error) {
    if (error instanceof Error && error.message === 'Comment not found') {
      throw new ExternalLinkValidationError('comment_not_found', 'Comment not found on this task');
    }
    throw error;
  }
}

/** Every link row is checked against its own project, and a comment link against its comment. */
async function assertRowReadable(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, row: ProjectLinkRow,
): Promise<void> {
  await assertLinksReadable(user, trx, tenant, row.project_id);
  if (row.entity_type === 'project_task_comment') await assertCommentAccess(user, trx, tenant, row.entity_id);
}

async function loadWritableLink(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, linkId: string,
): Promise<ProjectLinkRow> {
  const row = await lockExternalLink<ProjectLinkRow>(trx, tenant, linkId, ['project', ...TASK_LINK_ENTITY_TYPES]);
  await assertLinksWritable(user, trx, tenant, row.project_id);
  if (row.entity_type === 'project_task_comment') await assertCommentAccess(user, trx, tenant, row.entity_id);
  return row;
}

async function resolveTaskProjectId(trx: Knex.Transaction, tenant: string, taskId: string): Promise<string> {
  const db = tenantDb(trx, tenant);
  const query = db.table('project_tasks as pt');
  db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  const task: { project_id: string } | undefined = await query.where('pt.task_id', taskId).first('pp.project_id');
  if (!task) throw new ExternalLinkValidationError('task_not_found', 'Task not found');
  return task.project_id;
}

function toView(row: IExternalEntityLink, systems: readonly ITenantExternalSystem[]): IProjectExternalLinkView {
  return {
    ...toExternalLinkView(row, systems),
    entity_type: row.entity_type as ProjectLinkEntityType,
    project_id: row.project_id as string,
    task_id: row.task_id ?? null,
  };
}

/** Runs one link action: the coarse gate, a transaction, and expected failures as structured results. */
async function runLinkAction<T>(
  user: IUserWithRoles,
  tenant: string,
  action: 'read' | 'update',
  work: (trx: Knex.Transaction) => Promise<T>,
): Promise<T | ProjectExternalLinkActionError> {
  try {
    await assertLinkPermission(user, action);
    const { knex } = await createTenantKnex(tenant);
    return await withTransaction(knex, work);
  } catch (error) {
    const expected = projectExternalLinkErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

async function listLinks(
  user: IUserWithRoles,
  tenant: string,
  resolveProjectId: (trx: Knex.Transaction) => Promise<string>,
  owner: { entity_type: 'project'; project_id: string } | { task_id: string },
): Promise<IProjectExternalLinkView[] | ProjectExternalLinkActionError> {
  return runLinkAction(user, tenant, 'read', async (trx) => {
    try {
      await assertLinksReadable(user, trx, tenant, await resolveProjectId(trx));
    } catch (error) {
      if (error === LINKS_HIDDEN) return [];
      throw error;
    }
    const rows: ProjectLinkRow[] = await tenantDb(trx, tenant).table('external_entity_links')
      .where(owner)
      .orderBy([{ column: 'entity_type', order: 'asc' }, { column: 'created_at', order: 'asc' }]);
    const hiddenComments = await unreadableCommentIds(
      user, trx, tenant, rows.filter((row) => row.entity_type === 'project_task_comment').map((row) => row.entity_id),
    );
    const systems = await loadTenantExternalSystems(trx, tenant);
    return rows.filter((row) => !hiddenComments.has(row.entity_id)).map((row) => toView(row, systems));
  });
}

async function unreadableCommentIds(
  user: IUserWithRoles, trx: Knex.Transaction, tenant: string, commentIds: string[],
): Promise<ReadonlySet<string>> {
  if (commentIds.length === 0) return new Set();
  const existing = await filterExistingComments(trx, tenant, [...new Set(commentIds)]);
  try {
    const readable = await withTaskCommentBatchReadAccess(
      trx, tenant, user, { taskCommentIds: existing }, 'read', async ({ ids }) => new Set(ids),
    );
    return new Set(existing.filter((id) => !readable.has(id)));
  } catch (error) {
    // No access to task comments hides the links on them, not the links on the task.
    if (error instanceof Error && /^(Permission denied|Comment not found)/.test(error.message)) return new Set(existing);
    throw error;
  }
}

async function addLink(
  user: IUserWithRoles,
  tenant: string,
  resolveProjectId: (trx: Knex.Transaction) => Promise<string>,
  target: LinkOwnerTarget,
  fields: ExternalLinkFields,
): Promise<IProjectExternalLinkView | ProjectExternalLinkActionError> {
  return runLinkAction(user, tenant, 'update', async (trx) => {
    await assertLinksWritable(user, trx, tenant, await resolveProjectId(trx));
    const prepared = await prepareExternalLinkFor(trx, tenant, target, fields);
    if (prepared.entity_type === 'project_task_comment') {
      await assertCommentAccess(user, trx, tenant, prepared.entity_id);
    }
    const row = await insertExternalLink(trx, tenant, prepared, user.user_id);
    queueExternalLinkEvent(trx, 'ADDED', tenant, row, { type: 'user', userId: user.user_id });
    return toView(row, await loadTenantExternalSystems(trx, tenant));
  });
}

async function findByExternalLink<Match>(
  user: IUserWithRoles,
  tenant: string,
  input: ExternalLinkLookupInput,
  entityTypes: readonly ProjectLinkEntityType[],
  ownerId: (row: ProjectLinkRow) => string,
  toMatch: (row: ProjectLinkRow, link: IProjectExternalLinkView) => Match,
): Promise<Match | AmbiguousProjectExternalLink<Match> | null | ProjectExternalLinkActionError> {
  return runLinkAction(user, tenant, 'read', async (trx) => {
    const { links, systems } = await findLinksByExternalRecord<ProjectLinkRow>(trx, tenant, input, entityTypes);
    if (links.length === 0) return null;
    let readable: ProjectLinkRow[];
    try {
      readable = await selectReadableLinks(
        links,
        ownerId,
        (row) => assertRowReadable(user, trx, tenant, row),
        (error) => error === LINKS_HIDDEN || projectExternalLinkErrorFrom(error) !== null,
      );
    } catch (error) {
      if (error === LINKS_HIDDEN) return null;
      throw error;
    }
    const candidates = readable.map((row) => toMatch(row, toView(row, systems)));
    return candidates.length > 1 ? { ambiguous: true as const, candidates } : candidates[0];
  });
}

/** The links on the project itself; links on its tasks are read per task. */
export const getProjectExternalLinks = withAuth(
  async (user, { tenant }, projectId: string): Promise<IProjectExternalLinkView[] | ProjectExternalLinkActionError> =>
    listLinks(user, tenant, async () => projectId, { entity_type: 'project', project_id: projectId }),
);

/** The links on the task and on those of its comments the caller may read. */
export const getTaskExternalLinks = withAuth(
  async (user, { tenant }, taskId: string): Promise<IProjectExternalLinkView[] | ProjectExternalLinkActionError> =>
    listLinks(user, tenant, (trx) => resolveTaskProjectId(trx, tenant, taskId), { task_id: taskId }),
);

/** The origin and mirror links of every task in the project, by task, for its board and list. */
export const getProjectTaskLinkChips = withAuth(
  async (user, { tenant }, projectId: string): Promise<Record<string, TaskLinkChip[]> | ProjectExternalLinkActionError> =>
    runLinkAction(user, tenant, 'read', async (trx) => {
      try {
        await assertLinksReadable(user, trx, tenant, projectId);
      } catch (error) {
        if (error === LINKS_HIDDEN) return {};
        throw error;
      }
      const rows: ProjectLinkRow[] = await tenantDb(trx, tenant).table('external_entity_links')
        .where({ project_id: projectId, entity_type: 'project_task' })
        .whereIn('relationship', [...EXTERNAL_LINK_IDENTITY_RELATIONSHIPS])
        .orderBy('created_at', 'asc');
      const systems = await loadTenantExternalSystems(trx, tenant);
      const byTask = new Map<string, IProjectExternalLinkView[]>();
      for (const row of rows) {
        const taskId = row.task_id as string;
        byTask.set(taskId, [...(byTask.get(taskId) ?? []), toView(row, systems)]);
      }
      return Object.fromEntries([...byTask].map(([taskId, links]) => [taskId, toTaskLinkChips(links)]));
    }),
);

/** The systems a link can point to, for whoever may change project links. */
export const listProjectExternalSystems = withAuth(
  async (user, { tenant }): Promise<ExternalSystemOption[] | ProjectExternalLinkActionError> =>
    runLinkAction(user, tenant, 'update', async (trx) => toExternalSystemOptions(await loadTenantExternalSystems(trx, tenant))),
);

export const addProjectExternalLink = withAuth(
  async (user, { tenant }, input: AddProjectExternalLinkInput): Promise<IProjectExternalLinkView | ProjectExternalLinkActionError> => {
    const { project_id: projectId, ...fields } = input;
    return addLink(user, tenant, async () => projectId, { entity_type: 'project', project_id: projectId }, fields);
  },
);

export const addTaskExternalLink = withAuth(
  async (user, { tenant }, input: AddTaskExternalLinkInput): Promise<IProjectExternalLinkView | ProjectExternalLinkActionError> => {
    const { task_id: taskId, entity_type: entityType, comment_id: commentId, ...fields } = input;
    return addLink(
      user,
      tenant,
      async (trx) => {
        normalizeLinkEntityType(entityType, TASK_LINK_ENTITY_TYPES);
        return resolveTaskProjectId(trx, tenant, taskId);
      },
      entityType === 'project_task_comment'
        ? { entity_type: 'project_task_comment', task_id: taskId, comment_id: commentId }
        : { entity_type: 'project_task', task_id: taskId },
      fields,
    );
  },
);

/** Change a link on a project, a project task or a task comment. */
export const updateProjectExternalLink = withAuth(
  async (user, { tenant }, linkId: string, patch: UpdateProjectExternalLinkPatch): Promise<IProjectExternalLinkView | ProjectExternalLinkActionError> =>
    runLinkAction(user, tenant, 'update', async (trx) => {
      const existing = await loadWritableLink(user, trx, tenant, linkId);
      const row = await applyExternalLinkUpdate(trx, tenant, existing, patch);
      if (isExternalLinkChanged(existing, row)) {
        queueExternalLinkEvent(trx, 'UPDATED', tenant, row, { type: 'user', userId: user.user_id });
      }
      return toView(row, await loadTenantExternalSystems(trx, tenant));
    }),
);

/** Remove a link from a project, a project task or a task comment. */
export const removeProjectExternalLink = withAuth(
  async (user, { tenant }, linkId: string): Promise<{ link_id: string } | ProjectExternalLinkActionError> =>
    runLinkAction(user, tenant, 'update', async (trx) => {
      const existing = await loadWritableLink(user, trx, tenant, linkId);
      await deleteExternalLinkRow(trx, tenant, linkId);
      queueExternalLinkEvent(trx, 'REMOVED', tenant, existing, { type: 'user', userId: user.user_id });
      return { link_id: linkId };
    }),
);

/**
 * Find the project that carries an external record. The oldest link wins within one site. `realm` narrows to a
 * site ('' selects links without one); without it, readable projects on different sites are an ambiguous result.
 */
export const findProjectByExternalLink = withAuth(
  async (
    user, { tenant }, input: ExternalLinkLookupInput,
  ): Promise<ProjectExternalLinkMatch | AmbiguousProjectExternalLink<ProjectExternalLinkMatch> | null | ProjectExternalLinkActionError> =>
    findByExternalLink(
      user, tenant, input, ['project'],
      (row) => row.project_id,
      (row, link): ProjectExternalLinkMatch => ({ project_id: row.project_id, link }),
    ),
);

/** Find the task that carries an external record, itself or on one of its comments; see `findProjectByExternalLink`. */
export const findTaskByExternalLink = withAuth(
  async (
    user, { tenant }, input: ExternalLinkLookupInput,
  ): Promise<TaskExternalLinkMatch | AmbiguousProjectExternalLink<TaskExternalLinkMatch> | null | ProjectExternalLinkActionError> =>
    findByExternalLink(
      user, tenant, input, TASK_LINK_ENTITY_TYPES,
      (row) => row.task_id as string,
      (row, link): TaskExternalLinkMatch => ({ project_id: row.project_id, task_id: row.task_id as string, link }),
    ),
);
