import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  loadAuthorizedWorkflowTask,
  resolveWorkflowTaskSubject,
  updateAuthorizedWorkflowTask,
} from '@shared/workflow/persistence/workflowTaskAccess';

/**
 * Replace a workflow task's assigned users, for a caller who may access the task.
 * Role assignments are left as they are.
 */
export async function reassignWorkflowTaskInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskId: string,
  newAssigneeId: string
): Promise<void> {
  const subject = await resolveWorkflowTaskSubject(trx, tenant, user);
  const task = await loadAuthorizedWorkflowTask<any>(trx, tenant, subject, taskId, { forUpdate: true });

  const assignee = await tenantDb(trx, tenant).table('users')
    .where({ user_id: newAssigneeId, user_type: 'internal', is_inactive: false })
    .first('user_id');
  if (!assignee) {
    throw new Error('Invalid assignee: choose an active internal user');
  }

  await updateAuthorizedWorkflowTask(trx, tenant, task, {
    assigned_users: JSON.stringify([newAssigneeId]),
  });
}
