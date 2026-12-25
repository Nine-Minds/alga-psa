/**
 * Record-level project authorization, shared by surfaces that take a project
 * id from the caller.
 *
 * The coarse `project:read` / `project:update` RBAC check says the user may
 * work with projects at all; it says nothing about *this* project. Bundle
 * narrowing can restrict a user to a subset of the tenant's projects, so any
 * action that accepts a projectId has to run the kernel decision for that
 * record too. Mutations require both read and write scope. This module is the
 * one implementation used by project, task, staging, import, and export actions.
 */

import type { Knex } from 'knex';
import type { IProject, IUserWithRoles } from '@alga-psa/types';
import { assertRecordCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  createProjectActionDecider,
  toProjectAuthorizationRecord,
  type ProjectAuthorizationAction,
  type ProjectAuthorizationFields,
  type ProjectReadDecision,
} from '@alga-psa/authorization/projectReadAuthorization';
import ProjectModel from '../models/project';

// Keep the project package's existing name while delegating client decisions
// to main's shared client authorization API.
export { createClientAccessDecider as createClientReadDecider } from '@alga-psa/authorization/clientReadAuthorization';

export {
  createProjectActionDecider,
  toProjectAuthorizationRecord,
  type ProjectAuthorizationAction,
  type ProjectAuthorizationFields,
  type ProjectReadDecision,
} from '@alga-psa/authorization/projectReadAuthorization';

/** The read-action form of the shared project action decider. */
export async function createProjectReadDecider(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  apiKeyId?: string | null,
): Promise<(project: ProjectAuthorizationFields) => Promise<ProjectReadDecision>> {
  return createProjectActionDecider(conn, tenant, user, 'read', apiKeyId);
}

export async function createProjectReadAuthorizer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  action: ProjectAuthorizationAction = 'read',
  apiKeyId?: string | null,
): Promise<(project: ProjectAuthorizationFields) => Promise<boolean>> {
  const decide = await createProjectActionDecider(conn, tenant, user, action, apiKeyId);
  return async project => (await decide(project)).allowed;
}

/**
 * Builds a reusable project mutation decision for batch operations. Each row
 * must pass both its read scope and the requested write scope.
 */
export async function createProjectMutationAuthorizer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  action: 'update' | 'delete',
): Promise<(project: ProjectAuthorizationFields) => Promise<boolean>> {
  const decideMutation = await createProjectMutationDecisionAuthorizer(conn, tenant, user, action);
  return async (project) => {
    const decision = await decideMutation(project);
    return decision.readAllowed && decision.actionAllowed;
  };
}

async function createProjectMutationDecisionAuthorizer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  action: 'update' | 'delete',
): Promise<(project: ProjectAuthorizationFields) => Promise<{ readAllowed: boolean; actionAllowed: boolean }>> {
  const decideRead = await createProjectActionDecider(conn, tenant, user, 'read');
  const decideAction = await createProjectActionDecider(conn, tenant, user, action);
  return async (project) => {
    const readAllowed = (await decideRead(project)).allowed;
    const actionAllowed = readAllowed && (await decideAction(project)).allowed;
    return { readAllowed, actionAllowed };
  };
}

/**
 * Loads the project and throws unless the caller may read that record.
 * Returns the loaded project so callers do not have to fetch it twice.
 */
export async function assertProjectReadAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  apiKeyId?: string | null,
): Promise<IProject> {
  const project = await ProjectModel.getById(conn, tenant, projectId);
  if (!project) throw new Error('Project not found');
  const authorize = await createProjectReadAuthorizer(conn, tenant, user, 'read', apiKeyId);
  if (!(await authorize(project))) throw new Error('Permission denied: Cannot read project');
  return project;
}

/**
 * Loads a project and requires both its read scope and the requested mutation scope.
 * Keeping both decisions preserves existing record-level read restrictions.
 */
export async function assertProjectMutationAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: 'update' | 'delete',
  lockForUpdate = false,
): Promise<IProject> {
  const project = await ProjectModel.getById(conn, tenant, projectId, lockForUpdate);
  if (!project) {
    throw new Error('Project not found');
  }

  const authorizeRead = await createProjectReadAuthorizer(conn, tenant, user, 'read');
  if (!await authorizeRead(project)) {
    throw new Error('Permission denied: Cannot read project');
  }
  const authorizeMutation = await createProjectReadAuthorizer(conn, tenant, user, action);
  if (!await authorizeMutation(project)) {
    throw new Error(`Permission denied: Cannot ${action} project`);
  }

  return project;
}

/** The create gate for MSP project creation: candidate fields are judged by the read rules. */
export async function assertProjectCreateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  candidate: ProjectAuthorizationFields,
): Promise<void> {
  await assertRecordCreateAllowed(trx, {
    tenant,
    user,
    resourceType: 'project',
    record: toProjectAuthorizationRecord({ ...candidate, project_id: null }),
  }, 'project');
}
