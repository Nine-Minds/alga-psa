/**
 * Fixtures shared by the workflow task inbox authorization suites. Users are real rows
 * because `workflow_tasks.completed_by` has a foreign key to `users`, and roles are real
 * rows because the act-as check reads the principal's roles from `user_roles`.
 */
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import type { IUserWithRoles } from '@alga-psa/types';
import { createUser } from '../../../test-utils/testDataFactory';

export async function createRole(
  db: Knex,
  tenant: string,
  name = `role-${uuidv4()}`,
  portal = false,
  systemRoleKey?: string | null,
): Promise<string> {
  const roleId = uuidv4();
  await db('roles').insert({
    tenant,
    role_id: roleId,
    role_name: name,
    msp: !portal,
    client: portal,
    ...(systemRoleKey !== undefined ? { system_role_key: systemRoleKey } : {}),
  });
  return roleId;
}

export async function createActor(
  db: Knex,
  tenant: string,
  options: { userType?: 'internal' | 'client'; roleIds?: string[]; inactive?: boolean } = {},
): Promise<IUserWithRoles> {
  const userType = options.userType ?? 'internal';
  const roleIds = options.roleIds ?? [];
  const userId = await createUser(db, tenant, { user_type: userType, is_inactive: options.inactive });
  for (const roleId of roleIds) {
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }
  return {
    user_id: userId,
    tenant,
    user_type: userType,
    roles: roleIds.map((role_id) => ({ role_id })),
  } as unknown as IUserWithRoles;
}

/** A workflow task backed by the globally seeded `qbo_mapping_error` system definition. */
export async function seedWorkflowTask(
  db: Knex,
  tenant: string,
  options: {
    users?: string[] | null;
    roles?: string[] | null;
    status?: string;
    claimedBy?: string | null;
    completedBy?: string | null;
  } = {},
): Promise<string> {
  const taskId = uuidv4();
  await db('workflow_tasks').insert({
    task_id: taskId,
    tenant,
    execution_id: uuidv4(),
    task_definition_type: 'system',
    system_task_definition_task_type: 'qbo_mapping_error',
    title: 'Access test task',
    status: options.status ?? 'pending',
    priority: 'medium',
    context_data: JSON.stringify({ secret: 'context' }),
    assigned_users: options.users ? JSON.stringify(options.users) : null,
    assigned_roles: options.roles ? JSON.stringify(options.roles) : null,
    claimed_by: options.claimedBy ?? null,
    completed_by: options.completedBy ?? null,
  });
  return taskId;
}

/** The task row and its history, for asserting that a refused call changed nothing. */
export async function snapshotTask(db: Knex, tenant: string, taskId: string) {
  return {
    task: await db('workflow_tasks').where({ tenant, task_id: taskId }).first(),
    history: await db('workflow_task_history').where({ tenant, task_id: taskId }).orderBy('history_id'),
  };
}
