import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import {
  assertAssigneesInActorProjection,
  isResolverGovernedUser,
} from '@alga-psa/authorization/recordCreateAuthorization';
import type { IUser, IUserWithRoles } from '@alga-psa/types';
import { assertProjectActionAllowed } from './projectReadAuthorization';
import { lockTaskInPhase, lockTaskPhases } from './projectLocks';
import { assertProjectChildFieldsWritable } from './projectReadProjection';

/**
 * Task writes for a subject a built-in rule resolver governs (a co-managed seat technician working a shared project).
 * Every function here returns before it reads anything for every other user, so the MSP task paths pay nothing.
 */

/**
 * The coarse permission for a task write. Today's check is `project:update`, and it still decides for everyone who
 * holds it. A seat technician does not hold it (it would open the project's own edit actions); they hold
 * `project_task:update`, which counts here only while the kernel governs them, and the record-level decision
 * (`assertProjectActionAllowed`) still has to allow the write.
 */
// LEVERAGE: friction task-write-permission-is-project-update — every task write checks `project:update` (the permission to edit the
// project itself) while the catalog has `project_task:update` for exactly this; a seat technician holds only the latter, so the check
// is bent to accept it for a governed subject. Moving task actions to `project_task:*` needs a migration of every role that holds
// `project:update` today, which would change the MSP surface.
export async function assertTaskWritePermission(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
): Promise<void> {
  if (await hasPermission(user, 'project', 'update', trx)) return;
  if (await hasPermission(user, 'project_task', 'update', trx) && await isResolverGovernedUser(trx, { tenant, user })) return;
  throw new Error('Permission denied: Cannot update project');
}

/**
 * The task fields a governed subject may change through the task edit: the work's status, who has it, its checklist.
 * Tags are listed too, to match the screen, though they are written through the tag actions (which hold their own
 * record-scope and visibility checks), never through this edit. Everything
 * else on the task (name, description, dates, phase, hours, service) is the MSP's to plan. The edit form submits the
 * whole task, so a field outside this list is refused only when its value differs from what is stored, and a closed
 * field (never sent to the subject) is refused whenever it is named.
 */
export const GOVERNED_TASK_WRITABLE_FIELDS: readonly string[] = Object.freeze([
  'project_status_mapping_id', 'assigned_to', 'checklist_items', 'tags',
]);

const comparable = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  const text = String(value);
  const date = /^\d{4}-\d{2}-\d{2}T/.test(text) ? new Date(text) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : text;
};

export function assertGovernedTaskFieldsWritable(
  existing: Record<string, unknown>,
  data: Record<string, unknown>,
  closedFields: readonly string[],
): void {
  for (const [field, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (closedFields.includes(field)) throw new Error('Permission denied: Cannot update project');
    if (GOVERNED_TASK_WRITABLE_FIELDS.includes(field)) continue;
    if (comparable(value) !== comparable(existing[field])) throw new Error('Permission denied: Cannot update project');
  }
}

/**
 * A governed actor may assign task work only to the technicians of their own client (themselves included), the
 * people the S14 projection lists as `client_technician`; anyone else is refused. Whether that person may take the
 * work is `assertHumanWorkAssignee`, which the callers also run.
 */
export async function assertTaskAssigneesInActorProjection(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  assigneeIds: ReadonlyArray<string | null | undefined>,
  read: { governed: boolean },
): Promise<void> {
  if (!read.governed) return;
  await assertAssigneesInActorProjection(trx, { tenant, user, assigneeIds, kinds: ['client_technician'] }, 'this task to that person');
}

/**
 * Every check the board makes before a task edit, for surfaces that change a task from elsewhere (My Activities):
 * the coarse permission, the task's project under the read and update rules, the fields and the assignee.
 */
export async function assertTaskEditAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await assertTaskWritePermission(trx, tenant, user);
  const db = tenantDb(trx, tenant);
  const taskQuery = db.table('project_tasks');
  db.tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  const task = await taskQuery
    .where('project_tasks.task_id', taskId)
    .first('project_tasks.*', 'project_phases.project_id') as (Record<string, unknown> & { project_id: string }) | undefined;
  if (!task) throw new Error('Task not found');
  const access = await assertProjectActionAllowed(trx, tenant, user, task.project_id, 'update');
  assertProjectChildFieldsWritable(access.redactedFields, 'project_tasks', Object.keys(patch));
  // The task can move while the project lock is awaited. The caller writes under the locks taken here.
  const phaseId = task.phase_id as string;
  await lockTaskPhases(trx, tenant, [{ phaseId, projectId: task.project_id }]);
  const locked = await lockTaskInPhase(trx, tenant, taskId, phaseId);
  if (access.governed) assertGovernedTaskFieldsWritable(locked as unknown as Record<string, unknown>, patch, access.redactedFields);
  await assertTaskAssigneesInActorProjection(trx, tenant, user, [patch.assigned_to as string | null | undefined], access);
}
