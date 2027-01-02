/**
 * Who may read or change a `workflow_tasks` row. Every user-facing read and write goes
 * through this module; a task id is not a capability. Background writers with no user
 * (accounting sync, workflow runtime) do not.
 *
 * The rule, stated once here as `canAccessWorkflowTask` and once as SQL in
 * `applyWorkflowTaskAccess` (the matrix in workflowTasks.test.ts holds them together):
 *  1. The caller is `internal`, or a `service` principal using its own key.
 *  2. An assigned task (users or roles) is open to the listed users and role holders.
 *     A claim adds nothing.
 *  3. An unassigned task is open to everyone while pending, afterwards only to the
 *     claimant and the person who completed it.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { WorkflowTaskStatus } from './workflowTaskStatus';

export interface WorkflowTaskSubject {
  userId: string;
  userType: string | null | undefined;
  roleIds: string[];
  /**
   * Set only when a principal acts as the user. A role assignment then has to match the
   * principal's roles as well, so neither can borrow the other's access.
   */
  principalRoleIds?: string[];
}

export interface WorkflowTaskAccessFields {
  status: string;
  assigned_users?: unknown;
  assigned_roles?: unknown;
  claimed_by?: string | null;
  completed_by?: string | null;
}

/** Refusals and missing tasks are indistinguishable, so ids cannot be probed. */
export class WorkflowTaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task with ID ${taskId} not found`);
    this.name = 'WorkflowTaskNotFoundError';
  }
}

/** The caller may access the task, but its state does not allow the change. */
export class WorkflowTaskConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowTaskConflictError';
  }
}

export async function resolveWorkflowTaskSubject(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  viaPrincipalUserId?: string | null,
): Promise<WorkflowTaskSubject> {
  const subject: WorkflowTaskSubject = {
    userId: user.user_id,
    userType: user.user_type,
    roleIds: (user.roles ?? []).map((role) => role.role_id).filter(Boolean),
  };
  if (!viaPrincipalUserId) return subject;

  // As in hasApiContextPermission, an inactive or unknown principal holds nothing.
  const db = tenantDb(conn, tenant);
  const principal = await db.table('users')
    .where({ user_id: viaPrincipalUserId, is_inactive: false })
    .first('user_id');
  const roles: { role_id: string }[] = principal
    ? await db.table('user_roles').where({ user_id: viaPrincipalUserId }).select('role_id')
    : [];
  return { ...subject, principalRoleIds: roles.map((role) => role.role_id) };
}

function isEligibleCaller(subject: WorkflowTaskSubject): boolean {
  return Boolean(subject.userId) && (subject.userType === 'internal' || subject.userType === 'service');
}

/** SQL NULL, JSON null and `[]` all mean nobody is assigned. */
function isUnassigned(value: unknown): boolean {
  return value === null || value === undefined || (Array.isArray(value) && value.length === 0);
}

function listsAny(value: unknown, ids: string[]): boolean {
  return Array.isArray(value) && ids.some((id) => value.includes(id));
}

export function canAccessWorkflowTask(subject: WorkflowTaskSubject, task: WorkflowTaskAccessFields): boolean {
  if (!isEligibleCaller(subject)) return false;

  if (isUnassigned(task.assigned_users) && isUnassigned(task.assigned_roles)) {
    return task.status === WorkflowTaskStatus.PENDING
      || task.claimed_by === subject.userId
      || task.completed_by === subject.userId;
  }

  if (listsAny(task.assigned_users, [subject.userId])) return true;
  return listsAny(task.assigned_roles, subject.roleIds)
    && (subject.principalRoleIds === undefined || listsAny(task.assigned_roles, subject.principalRoleIds));
}

/** jsonb `@>` needs a JSON string; a raw JS array is bound as a Postgres array and rejected. */
function whereListsAny(query: Knex.QueryBuilder, column: string, ids: string[]): void {
  query.where(function () {
    if (ids.length === 0) this.whereRaw('1 = 0');
    for (const id of ids) {
      this.orWhereRaw('?? @> ?::jsonb', [column, JSON.stringify([id])]);
    }
  });
}

function whereUnassigned(query: Knex.QueryBuilder, column: string): void {
  query.where(function () {
    this.whereNull(column)
      .orWhereRaw("?? = '[]'::jsonb", [column])
      .orWhereRaw("?? = 'null'::jsonb", [column]);
  });
}

/** `canAccessWorkflowTask` as a filter on an unaliased `workflow_tasks` query. */
export function applyWorkflowTaskAccess<TQuery extends Knex.QueryBuilder>(
  query: TQuery,
  subject: WorkflowTaskSubject,
): TQuery {
  if (!isEligibleCaller(subject)) {
    query.whereRaw('1 = 0');
    return query;
  }

  const { userId, roleIds, principalRoleIds } = subject;
  query.where(function () {
    this.where(function () {
      whereListsAny(this, 'assigned_users', [userId]);
    });
    this.orWhere(function () {
      whereListsAny(this, 'assigned_roles', roleIds);
      if (principalRoleIds !== undefined) whereListsAny(this, 'assigned_roles', principalRoleIds);
    });
    this.orWhere(function () {
      whereUnassigned(this, 'assigned_users');
      whereUnassigned(this, 'assigned_roles');
      this.where(function () {
        this.where('status', WorkflowTaskStatus.PENDING)
          .orWhere('claimed_by', userId)
          .orWhere('completed_by', userId);
      });
    });
  });
  return query;
}

/**
 * Load a task the subject may access, or throw `WorkflowTaskNotFoundError`. A mutation
 * passes `forUpdate` and writes in the same transaction.
 */
export async function loadAuthorizedWorkflowTask<TTask extends WorkflowTaskAccessFields = Record<string, any> & WorkflowTaskAccessFields>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  subject: WorkflowTaskSubject,
  taskId: string,
  options: { forUpdate?: boolean } = {},
): Promise<TTask> {
  const query = tenantDb(conn, tenant).table('workflow_tasks').where({ task_id: taskId });
  if (options.forUpdate) query.forUpdate();
  const task = (await query.first()) as TTask | undefined;
  if (!task || !canAccessWorkflowTask(subject, task)) {
    throw new WorkflowTaskNotFoundError(taskId);
  }
  return task;
}

export const OPEN_STATUSES: string[] = [WorkflowTaskStatus.PENDING, WorkflowTaskStatus.CLAIMED];

/** Completing, dismissing and cancelling are only possible while the task is open. */
export function assertWorkflowTaskOpen(task: WorkflowTaskAccessFields, verb: string): void {
  if (!OPEN_STATUSES.includes(task.status)) {
    throw new WorkflowTaskConflictError(`Task is in ${task.status} state and cannot be ${verb}`);
  }
}

/** A conditional write matched no row: the task moved on after it was loaded. */
export function workflowTaskChangedError(): WorkflowTaskConflictError {
  return new WorkflowTaskConflictError('Task changed while it was being updated and cannot be updated');
}

/**
 * Update a task loaded with `loadAuthorizedWorkflowTask`, only if its status still is
 * the one that was authorized.
 */
export async function updateAuthorizedWorkflowTask(
  trx: Knex.Transaction,
  tenant: string,
  task: WorkflowTaskAccessFields & { task_id: string },
  updates: Record<string, unknown>,
): Promise<void> {
  const updated = await tenantDb(trx, tenant).table('workflow_tasks')
    .where({ task_id: task.task_id, status: task.status })
    .update({ ...updates, updated_at: new Date() });
  if (!updated) throw workflowTaskChangedError();
}
