/**
 * The one authorization boundary for project task comments. Every comment
 * operation, from the web server actions and the REST controller alike, runs
 * inside `withTaskCommentAccess`:
 *
 *   1. coarse `project_task:*` permission (a record-level pass never rescues a caller without it),
 *   2. resolve the target to its parent project inside one transaction, tenant-scoped,
 *   3. the record-level project authorizer (read for read/react, update for writes),
 *   4. for update/delete of someone else's comment, an MSP principal with project-task update
 *      authority (client users may only edit/delete their own comments),
 *   5. only then the caller's work, on the same transaction.
 *
 * A missing task/comment and a project the caller may not access throw the same
 * error, so ids cannot be probed.
 */

import { tenantDb, withTransaction } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import { isMspPrincipalUserType } from '@alga-psa/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { admitCommentAudienceReader, commentAudienceVisibleSql } from '@alga-psa/shared/lib/commentAudience';
import {
  createRecordProjectionPolicy,
  PROJECT_RECORD_SOURCE,
  PROJECT_TASK_COMMENT_SEARCH_SOURCE,
  PROJECT_TASK_RECORD_SOURCE,
  type RecordProjectionPolicy,
  type RedactableRecordSource,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { isCoManagedSharedWorkError } from '@alga-psa/co-managed/sharedWorkIdentity';
import type { Knex } from 'knex';
import ProjectModel from '../../models/project';
import { lockProjects } from '../projectLocks';
import { createProjectActionDecider, type ProjectReadDecision } from '../projectReadAuthorization';
import { COLLABORATION_DENIED, collaborationActive, resolveTaskCommentCollaboration, type TaskCommentCollaboration } from './taskCommentCollaboration';

export type TaskCommentAction = 'read' | 'create' | 'update' | 'delete' | 'react';

export type TaskCommentTarget = { taskId: string } | { taskCommentId: string };
/** Batch reads: unauthorized ids are dropped from the context rather than rejected. */
export type TaskCommentBatchTarget = { taskIds: string[] } | { taskCommentIds: string[] };

export type TaskCommentAccessRow = { taskId: string; projectId: string };
export type TaskCommentAccessContext = TaskCommentAccessRow & {
  trx: Knex.Transaction;
  /** A built-in rule resolver governs the caller (a seat technician); read from the project decision, at no cost. */
  governed: boolean;
  /** user_id is null for collaborator- and contact-authored rows. */
  comment?: { task_comment_id: string; task_id: string; user_id: string | null };
  /** Present only for an active co-managed workspace (see taskCommentCollaboration.ts). */
  collaboration?: TaskCommentCollaboration;
};
export type TaskCommentBatchAccessContext = {
  trx: Knex.Transaction;
  /** Authorized task ids (taskIds target) or comment ids (taskCommentIds target). */
  ids: string[];
  /** Present only for an active co-managed workspace; admits exactly `ids`' tasks. */
  collaboration?: TaskCommentCollaboration;
  /** comment id -> task id, for per-task redaction of a comment batch. */
  taskIdByComment?: ReadonlyMap<string, string>;
};

const COARSE_PERMISSION: Record<TaskCommentAction, 'read' | 'create' | 'update' | 'delete'> = {
  read: 'read',
  react: 'read',
  create: 'create',
  update: 'update',
  delete: 'delete',
};

const NOT_FOUND = {
  task: 'Task not found',
  comment: 'Comment not found',
} as const;

type ResolvedTask = { task_id: string; project_id: string };
type CommentRow = { task_comment_id: string; task_id: string; user_id: string | null };

async function resolveTasks(trx: Knex.Transaction, tenant: string, taskIds: string[]): Promise<ResolvedTask[]> {
  if (taskIds.length === 0) return [];
  const query = tenantDb(trx, tenant).table('project_tasks');
  tenantDb(trx, tenant).tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  return await query
    .whereIn('project_tasks.task_id', taskIds)
    .select('project_tasks.task_id', 'project_phases.project_id') as ResolvedTask[];
}

/** False when the task is no longer in the project it was resolved to. */
async function lockCommentTask(trx: Knex.Transaction, tenant: string, taskId: string, projectId: string): Promise<boolean> {
  await lockProjects(trx, tenant, [projectId]);
  const db = tenantDb(trx, tenant);
  const current = await db.table('project_tasks').where({ task_id: taskId }).first('phase_id');
  if (!current) return false;
  const phase = await db.table('project_phases')
    .where({ phase_id: current.phase_id, project_id: projectId }).forUpdate().first('phase_id');
  if (!phase) return false;
  return Boolean(await db.table('project_tasks')
    .where({ task_id: taskId, phase_id: current.phase_id }).forUpdate().first('task_id'));
}

async function resolveComments(trx: Knex.Transaction, tenant: string, commentIds: string[]): Promise<CommentRow[]> {
  if (commentIds.length === 0) return [];
  return await tenantDb(trx, tenant).table('project_task_comments')
    .whereIn('task_comment_id', commentIds)
    .select('task_comment_id', 'task_id', 'user_id') as CommentRow[];
}

/**
 * The coarse permission. Returns true when the caller lacks it but holds `project_task:update` for an action that
 * `update` can stand in for (a seat technician holds update, not create or delete): the caller must then be a
 * subject the kernel governs, which the record-level decision establishes (`requireGovernedStandIn`).
 */
async function assertCoarse(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  action: TaskCommentAction,
  permissionAction = COARSE_PERMISSION[action],
): Promise<boolean> {
  if (permissionAction === 'read' ? await canReadTaskComments(trx, user) : await hasPermission(user, 'project_task', permissionAction, trx)) return false;
  if ((permissionAction === 'create' || permissionAction === 'delete') && await hasPermission(user, 'project_task', 'update', trx)) {
    return true;
  }
  throw new Error(`Permission denied: Cannot ${permissionAction} project_task`);
}

function requireGovernedStandIn(standIn: boolean, governed: boolean, action: TaskCommentAction): void {
  if (standIn && !governed) throw new Error(`Permission denied: Cannot ${COARSE_PERMISSION[action]} project_task`);
}

const COMMENT_IRRELEVANT_PROJECT_FIELDS = new Set(['budgeted_hours', 'billing_profile_id', 'service_id']);

export function canReadTaskComments(trx: Knex.Transaction, user: IUserWithRoles): Promise<boolean> {
  return hasPermission(user, 'project_task', 'read', trx);
}

const COMMENT_THREAD_SOURCE: RedactableRecordSource = {
  resource: ['comment_threads'],
  identifier: ['thread_id', 'root_comment_id', 'comment_threads.root_comment_id'],
  fields: {},
  derived: { audience: ['collaboration_audience', 'is_internal'] },
};

const COMMENT_METADATA_SOURCE: RedactableRecordSource = {
  ...PROJECT_TASK_COMMENT_SEARCH_SOURCE,
  fields: {
    author: ['users', 'author_kind', 'author_type', 'user_id', 'contact_id', 'actor_reference_id',
      'actor_display_name', 'actor_organization_name', 'organization_name',
      'users.first_name', 'users.last_name', 'users.email', 'users.avatar_url', 'users.icon',
      'first_name', 'last_name', 'email', 'avatar_url'],
    reactions: ['project_task_comment_reactions', 'reaction_user_names'],
    collaboration_revision: ['revision'],
  },
};

/** Full native responses include metadata. Deny the row if any emitted source is hidden. */
export function canReadTaskCommentSources(policy: RecordProjectionPolicy): boolean {
  return policy.readable('project_id', PROJECT_RECORD_SOURCE)
    && policy.readable('task_id', PROJECT_TASK_RECORD_SOURCE)
    && ['body', 'task_comment_id', 'task_id', 'thread_id', 'parent_comment_id', 'author',
      'created_at', 'updated_at', 'edited_at', 'deleted_at', 'collaboration_revision',
      'reactions', 'metadata', 'audience', 'can_edit', 'can_reply', 'can_react', 'tenant']
      .every(field => policy.readable(field, COMMENT_METADATA_SOURCE))
    && policy.readable('audience', COMMENT_THREAD_SOURCE);
}

function redactionsBlockTaskCommentMutation(redactedFields: readonly string[]): boolean {
  return redactedFields.some(field => !COMMENT_IRRELEVANT_PROJECT_FIELDS.has(field.replace(/^(projects|project)\./, '')));
}

/** Live comment admission for search after coarse task read and parent project authorization. */
export async function createSearchableTaskCommentRelation(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectIds: string[],
): Promise<{ query: Knex.QueryBuilder; isCurrent(): Promise<boolean> } | null> {
  if (projectIds.length === 0) return null;
  const reader = await admitCommentAudienceReader(trx, tenant, {
    userId: user.user_id, userType: user.user_type ?? '', seatReader: user.seat_reader,
  });
  if (!reader || (reader.kind === 'requester' && !user.clientId)) return null;

  const scoped = tenantDb(trx, tenant);
  const query = scoped.table('project_task_comments as pc');
  scoped.tenantJoin(query, 'comment_threads as thread', 'thread.thread_id', 'pc.thread_id', {
    on: (join) => join.andOn('thread.project_task_id', '=', 'pc.task_id'),
  });
  scoped.tenantJoin(query, 'project_task_comments as root', 'root.task_comment_id', 'thread.root_comment_id', {
    on: (join) => join.andOn('root.thread_id', '=', 'thread.thread_id').andOn('root.task_id', '=', 'pc.task_id'),
  });
  scoped.tenantJoin(query, 'project_tasks as task', 'task.task_id', 'pc.task_id');
  scoped.tenantJoin(query, 'project_phases as phase', 'phase.phase_id', 'task.phase_id');
  scoped.tenantJoin(query, 'projects as owner', 'owner.project_id', 'phase.project_id');
  query.whereNull('pc.deleted_at').whereNull('thread.ticket_id')
    .whereRaw('owner.project_id = ANY(?::uuid[])', [projectIds])
    .where(commentAudienceVisibleSql(trx, reader, {
      // Native project comments store the visibility flag only on the thread.
      thread: 'thread', root: 'thread', ownerTenant: 'owner.tenant', ownerClient: 'owner.client_id',
    }));
  if (reader.kind === 'requester') {
    query.where('owner.client_id', user.clientId ?? null);
  }

  const admissions: TaskCommentCollaboration[] = [];
  if (await collaborationActive(trx, tenant)) {
    const tasks = await query.clone().orderBy('owner.project_id')
      .distinct<{ project_id: string; task_id: string }[]>('owner.project_id', 'pc.task_id');
    const tasksByProject = new Map<string, string[]>();
    for (const task of tasks) {
      const ids = tasksByProject.get(task.project_id) ?? [];
      ids.push(task.task_id);
      tasksByProject.set(task.project_id, ids);
    }
    const admittedTaskIds: string[] = [];
    for (const ids of tasksByProject.values()) {
      try {
        const access = await trx.transaction(savepoint =>
          resolveTaskCommentCollaboration(trx, savepoint, tenant, user, ids, 'read'));
        if (access) {
          admissions.push(access);
          admittedTaskIds.push(...access.taskIds);
        }
      } catch (error) {
        // A denied collaboration scope must not erase ordinary project hits.
        if (!(error instanceof Error) || error.message !== COLLABORATION_DENIED) throw error;
      }
    }
    if (admittedTaskIds.length === 0) return null;
    query.whereRaw('pc.task_id = ANY(?::uuid[])', [admittedTaskIds]);
  }

  return {
    query: query.select('pc.tenant', 'pc.task_comment_id', 'pc.task_id', 'owner.project_id'),
    async isCurrent() {
      try {
        for (const admission of admissions) await admission.assertCurrent(trx);
        return true;
      } catch (error) {
        if (isCoManagedSharedWorkError(error)) return false;
        throw error;
      }
    },
  };
}

/** Per-project record decisions, memoised for the request. */
function projectDecider(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  recordActions: readonly ('read' | 'update')[],
  mutation: boolean,
  apiKeyId?: string | null
) {
  const decisions = new Map<string, Promise<ProjectReadDecision>>();
  const deciders = new Map<'read' | 'update', ReturnType<typeof createProjectActionDecider>>();
  return (projectId: string): Promise<ProjectReadDecision> => {
    let decision = decisions.get(projectId);
    if (!decision) {
      decision = (async () => {
        const project = await ProjectModel.getById(trx, tenant, projectId);
        if (!project) return { allowed: false, redactedFields: [], governed: false };
        let governed = false;
        for (const recordAction of recordActions) {
          let decider = deciders.get(recordAction);
          if (!decider) {
            decider = createProjectActionDecider(trx, tenant, user, recordAction, apiKeyId);
            deciders.set(recordAction, decider);
          }
          const actionDecision = await (await decider)(project);
          governed = governed || Boolean(actionDecision.governed);
          // Parent-project redactions may hide the source fields behind comment bodies,
          // author identities, or other child details. Fail closed for this child surface.
          const fields = actionDecision.redactedFields ?? [];
          const blocked = mutation
            ? redactionsBlockTaskCommentMutation(fields)
            : !canReadTaskCommentSources(createRecordProjectionPolicy(fields, PROJECT_RECORD_SOURCE));
          if (!actionDecision.allowed || blocked) {
            return {
              allowed: false,
              redactedFields: actionDecision.redactedFields ?? [],
              governed: Boolean(actionDecision.governed),
            };
          }
        }
        return { allowed: true, redactedFields: [], governed };
      })();
      decisions.set(projectId, decision);
    }
    return decision;
  };
}

export async function withTaskCommentAccess<T>(
  db: Knex,
  tenant: string,
  user: IUserWithRoles,
  target: TaskCommentTarget,
  action: TaskCommentAction,
  work: (ctx: TaskCommentAccessContext) => Promise<T>,
  apiKeyId?: string | null,
): Promise<T> {
  return withTransaction(db, async (trx: Knex.Transaction) => {
    const standIn = await assertCoarse(trx, user, action);

    const byComment = 'taskCommentId' in target;
    const notFound = byComment ? NOT_FOUND.comment : NOT_FOUND.task;
    const writes = action === 'create' || action === 'update' || action === 'delete';

    let comment: CommentRow | undefined;
    let taskId: string;
    if (byComment) {
      [comment] = await resolveComments(trx, tenant, [target.taskCommentId]);
      if (!comment) throw new Error(notFound);
      taskId = comment.task_id;
    } else {
      taskId = target.taskId;
    }

    const [task] = await resolveTasks(trx, tenant, [taskId]);
    if (!task) throw new Error(notFound);
    // A write holds the owning project, phase and task, so the task cannot move under it. A reaction writes too.
    if (action !== 'read' && !await lockCommentTask(trx, tenant, taskId, task.project_id)) throw new Error(notFound);

    const decide = projectDecider(trx, tenant, user, writes ? ['read', 'update'] : ['read'], action !== 'read', apiKeyId);
    const decision = await decide(task.project_id);
    if (!decision.allowed) throw new Error(notFound);
    requireGovernedStandIn(standIn, decision.governed, action);

    // A seat technician (governed) edits and deletes their own comments only, whatever project_task:update would
    // otherwise let an MSP principal do to someone else's.
    if (comment && (action === 'update' || action === 'delete') && comment.user_id !== user.user_id && decision.governed) {
      throw new Error(`You can only ${action === 'update' ? 'edit' : 'delete'} your own comments`);
    }
    if (comment && (action === 'update' || action === 'delete') && comment.user_id !== user.user_id) {
      // Someone else's comment: only an MSP principal with project-task update authority. Client users
      // are limited to their own comments whatever their RBAC grants. The record-level update decision
      // over the parent project was already made above (writes use the update action).
      if (!isMspPrincipalUserType(user.user_type) || !(await hasPermission(user, 'project_task', 'update', trx))) {
        throw new Error(`You can only ${action === 'update' ? 'edit' : 'delete'} your own comments`);
      }
    }

    // Co-managed workspaces only: null (and no statement issued) for every other tenant.
    const collaboration = await resolveTaskCommentCollaboration(db, trx, tenant, user, [taskId], writes || action === 'react' ? 'update' : 'read');
    const result = await work({ trx, taskId, projectId: task.project_id, governed: decision.governed, ...(comment ? { comment } : {}), ...(collaboration ? { collaboration } : {}) });
    await collaboration?.assertCurrent();
    return result;
  });
}

/** Read-level batch access: returns only the ids whose parent project the caller may read. */
export async function withTaskCommentBatchReadAccess<T>(
  db: Knex,
  tenant: string,
  user: IUserWithRoles,
  target: TaskCommentBatchTarget,
  action: 'read',
  work: (ctx: TaskCommentBatchAccessContext) => Promise<T>,
  apiKeyId?: string | null,
): Promise<T> {
  return withTransaction(db, async (trx: Knex.Transaction) => {
    await assertCoarse(trx, user, action);
    const decideRead = projectDecider(trx, tenant, user, ['read'], false, apiKeyId);
    const decide = async (projectId: string): Promise<boolean> => (await decideRead(projectId)).allowed;

    let allowed: string[];
    if ('taskIds' in target) {
      const tasks = await resolveTasks(trx, tenant, target.taskIds);
      const flags = await Promise.all(tasks.map((t) => decide(t.project_id)));
      allowed = tasks.filter((_, i) => flags[i]).map((t) => t.task_id);
    } else {
      const comments = await resolveComments(trx, tenant, target.taskCommentIds);
      const tasks = await resolveTasks(trx, tenant, [...new Set(comments.map((c) => c.task_id))]);
      const projectByTask = new Map(tasks.map((t) => [t.task_id, t.project_id]));
      const flags = await Promise.all(comments.map(async (c) => {
        const projectId = projectByTask.get(c.task_id);
        return projectId ? decide(projectId) : false;
      }));
      allowed = comments.filter((_, i) => flags[i]).map((c) => c.task_comment_id);
    }

    let collaboration: TaskCommentCollaboration | null = null;
    let taskIdByComment: Map<string, string> | undefined;
    if (allowed.length > 0 && await collaborationActive(db, tenant)) {
      let taskIds: string[];
      if ('taskIds' in target) {
        taskIds = allowed;
      } else {
        const rows = await resolveComments(trx, tenant, allowed);
        taskIdByComment = new Map(rows.map((row) => [row.task_comment_id, row.task_id]));
        taskIds = [...new Set(rows.map((row) => row.task_id))];
      }
      collaboration = await resolveTaskCommentCollaboration(db, trx, tenant, user, taskIds, 'read');
    }
    const result = await work({ trx, ids: allowed, ...(collaboration ? { collaboration, ...(taskIdByComment ? { taskIdByComment } : {}) } : {}) });
    await collaboration?.assertCurrent();
    return result;
  });
}
