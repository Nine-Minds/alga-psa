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
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { assertRecordCreateAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  createProjectActionDecider,
  projectUpdateAuthorizationCandidate,
  resolveProjectCandidateRedactions,
  toProjectAuthorizationRecord,
  type ProjectAuthorizationAction,
  type ProjectAuthorizationFields,
  type ProjectReadDecision,
} from '@alga-psa/authorization/projectReadAuthorization';
import ProjectModel from '../models/project';
import { assertProjectFieldsWritable } from './projectReadProjection';
import { projectReadProjection } from './projectListProjection';

// Keep the project package's existing name while delegating client decisions
// to main's shared client authorization API.
export { createClientAccessDecider as createClientReadDecider } from '@alga-psa/authorization/clientReadAuthorization';

export {
  authorizeProjectRecordAccess,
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

/**
 * Full record-level project decision, including the fields hidden for this
 * reader. Callers that return project data must apply `redactedFields` rather
 * than collapsing the decision to a boolean.
 */
export async function createProjectReadAuthorizer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  action: ProjectAuthorizationAction = 'read',
  apiKeyId?: string | null,
): Promise<(project: ProjectAuthorizationFields) => Promise<ProjectReadDecision>> {
  const decide = await createProjectActionDecider(conn, tenant, user, action, apiKeyId);
  return async project => decide(project);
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

/** Authorizes one record as it will be persisted, preserving both read and write redactions. */
export async function assertProjectRecordActionAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  project: ProjectAuthorizationFields,
  action: ProjectAuthorizationAction,
  apiKeyId?: string | null,
): Promise<ProjectReadDecision> {
  const read = await (await createProjectReadAuthorizer(conn, tenant, user, 'read', apiKeyId))(project);
  if (!read.allowed || !projectReadableRecord('project', project, read.redactedFields ?? [])) {
    throw new Error('Permission denied: Cannot read project');
  }
  if (action === 'read') return { ...read, redactedFields: read.redactedFields ?? [] };

  const write = await (await createProjectReadAuthorizer(conn, tenant, user, action, apiKeyId))(project);
  const redactedFields = [...new Set([...(read.redactedFields ?? []), ...(write.redactedFields ?? [])])];
  if (!write.allowed || !projectReadableRecord('project', project, redactedFields)) {
    throw new Error(`Permission denied: Cannot ${action} project`);
  }
  return { ...read, redactedFields };
}

/** Loads the tenant-scoped project and enforces the requested record action. */
export async function assertProjectActionAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: ProjectAuthorizationAction,
  apiKeyId?: string | null,
  lockForUpdate = action !== 'read' && conn.isTransaction === true,
): Promise<ProjectReadDecision & { project: IProject }> {
  const project = await ProjectModel.getById(conn, tenant, projectId, lockForUpdate);
  if (!project) throw new Error('Project not found');
  return { project, ...await assertProjectRecordActionAllowed(conn, tenant, user, project, action, apiKeyId) };
}

/**
 * What a mutation's response may show of the written row. This gates nothing:
 * the write must already have passed assertProjectMutationAllowed.
 */
export async function decideProjectResponseProjection(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  project: ProjectAuthorizationFields,
): Promise<ProjectReadDecision> {
  return (await createProjectReadAuthorizer(conn, tenant, user))(project);
}

/** Load and project a tenant-scoped record with the decision for this read. */
export async function readProjectRecord(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
): Promise<{ project: IProject; decision: ProjectReadDecision }> {
  const record = await ProjectModel.getByIdRecord(conn, tenant, projectId);
  if (!record) throw new Error('Project not found');
  const authorize = await createProjectReadAuthorizer(conn, tenant, user);
  const decision = await authorize(record);
  const project = decision.allowed ? projectReadProjection(record, decision.redactedFields) : null;
  if (!project) throw new Error('Permission denied: Cannot read project');
  return { project, decision };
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
  return (await assertProjectActionAllowed(conn, tenant, user, projectId, 'read', apiKeyId)).project;
}

export async function assertProjectMutationAllowed(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: 'update' | 'delete',
  lockForUpdate = conn.isTransaction === true,
): Promise<IProject> {
  return (await assertProjectActionAllowed(conn, tenant, user, projectId, action, undefined, lockForUpdate)).project;
}

/** Creation applies the kernel's candidate rules. Updates also require effective read and update on the merged row. */
export async function assertProjectCandidateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  input:
    | { action: 'create'; user: SubjectUserInput; candidate: ProjectAuthorizationFields }
    | { action: 'update'; user: IUserWithRoles; project: ProjectAuthorizationFields; patch: ProjectAuthorizationFields },
): Promise<ProjectReadDecision | undefined> {
  if (input.action === 'create') {
    await assertRecordCreateAllowed(trx, {
      tenant,
      user: input.user,
      resourceType: 'project',
      record: toProjectAuthorizationRecord({ ...input.candidate, project_id: null }),
    }, 'project');
    return;
  }

  const candidate = projectUpdateAuthorizationCandidate(input.project, input.patch);
  if (!candidate) return;
  try {
    return await assertProjectRecordActionAllowed(trx, tenant, input.user, candidate, 'update');
  } catch (error) {
    if (error instanceof Error && error.message === 'Permission denied: Cannot read project') {
      throw new Error('Permission denied: Cannot update project scope');
    }
    throw error;
  }
}

export async function assertProjectCreateAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  candidate: ProjectAuthorizationFields,
): Promise<void> {
  await assertProjectCandidateAllowed(trx, tenant, { action: 'create', user, candidate });
}

/**
 * Refuses creating a project with a field the caller's rules would hide from them on it. `submittedFields` names
 * only what the caller chose: server-generated and defaulted values are not theirs. This does not decide who may
 * create; call it after assertProjectCreateAllowed and before anything is written.
 */
export async function assertProjectCreateFieldsAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  candidate: ProjectAuthorizationFields,
  submittedFields: readonly string[],
  apiKeyId?: string | null,
): Promise<void> {
  const redactedFields = await resolveProjectCandidateRedactions(trx, tenant, user, {
    client_id: candidate.client_id,
    assigned_to: candidate.assigned_to,
  }, apiKeyId);
  try {
    assertProjectFieldsWritable(redactedFields, submittedFields);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('Permission denied')) throw error;
    throw new Error('Permission denied: Cannot create a project with fields that are hidden from you');
  }
}
