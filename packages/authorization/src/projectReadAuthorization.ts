import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { IProject, IUser, IUserWithRoles } from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
} from './kernel';
import { resolveAuthorizationSubject } from './subject';
import type { SubjectUserInput } from './subject/assemble';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import { resolveAppliedBuiltinResolvers } from './kernel/builtinRuleResolvers';
import { createBundleNarrowingProvider } from './bundles/narrowingProvider';

export type ProjectAuthorizationFields = { project_id?: string | null; client_id?: string | null; assigned_to?: string | null };

export function toProjectAuthorizationRecord(project: ProjectAuthorizationFields): AuthorizationRecord {
  const assignedUserIds =
    typeof project.assigned_to === 'string' && project.assigned_to.length > 0 ? [project.assigned_to] : [];

  return {
    id: project.project_id ?? null,
    ownerUserId: project.assigned_to ?? null,
    assignedUserIds,
    clientId: project.client_id ?? null,
  };
}

export interface ProjectReadDecision {
  allowed: boolean;
  /** Field restrictions for this project and action. */
  redactedFields: string[];
  /**
   * A built-in rule resolver governs the reader (a co-managed seat technician). Read from the subject this decision
   * already resolved, so it costs nothing; task writes use it to run the checks only a governed subject is held to.
   */
  governed: boolean;
}

export type ProjectAuthorizationAction = 'read' | 'update' | 'delete';

/** Subject, kernel and request cache for one user's project decisions, resolved once per request. */
async function createProjectAuthorizationContext(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  apiKeyId?: string | null,
  requestCache = new RequestLocalAuthorizationCache(),
) {
  // A failed lookup propagates: a subject that cannot be resolved gets no decision, hence no access.
  const subject = await resolveAuthorizationSubject(conn, { tenant, user, apiKeyId, requestCache });
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: createBundleNarrowingProvider(conn),
    rbacEvaluator: async () => true,
  });

  return (projectId: string | undefined, project: ProjectAuthorizationFields, action: ProjectAuthorizationAction) => ({
    authorizationKernel,
    evaluation: {
      subject,
      resource: { type: 'project', action, id: projectId },
      record: toProjectAuthorizationRecord(project),
      requestCache,
      knex: conn,
    },
  });
}

/**
 * The record-level project decision for one user and action, reusable across many projects in one request (subject
 * and kernel are resolved once). Carries the kernel's redaction set and whether a built-in resolver governs the user
 * with the verdict, so a caller that renders or forwards project data can mask it and one that writes can apply the
 * checks only a governed subject is held to. `read` is decided by the kernel's resource path; `update` and `delete`
 * by its mutation path (which also runs the seat write admission gate). A row without a project id is not allowed.
 */
export async function createProjectActionDecider(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  action: ProjectAuthorizationAction = 'read',
  apiKeyId?: string | null
): Promise<(project: ProjectAuthorizationFields) => Promise<ProjectReadDecision>> {
  const prepare = await createProjectAuthorizationContext(conn, tenant, user, apiKeyId);

  return async (project: ProjectAuthorizationFields): Promise<ProjectReadDecision> => {
    const projectId = project.project_id;
    if (!projectId) {
      return { allowed: false, redactedFields: [], governed: false };
    }

    const { authorizationKernel, evaluation } = prepare(projectId, project, action);
    const decision = action === 'read'
      ? await authorizationKernel.authorizeResource(evaluation)
      : await authorizationKernel.authorizeMutation(evaluation);

    return {
      allowed: decision.allowed,
      redactedFields: [...(decision.redactedFields ?? [])],
      governed: resolveAppliedBuiltinResolvers(evaluation).length > 0,
    };
  };
}

/** The read-action form of {@link createProjectActionDecider}. */
export async function createProjectReadDecider(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser
): Promise<(project: ProjectAuthorizationFields) => Promise<ProjectReadDecision>> {
  return createProjectActionDecider(conn, tenant, user, 'read');
}

/**
 * The boolean form of the project record decision, for callers that only need allow/deny.
 * `update` and `delete` are decided by the kernel's mutation path, which refuses a project the user's
 * read rules do not allow before it evaluates the write rules. Returns false for a row without a project id.
 */
export async function createProjectReadAuthorizer(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  action: ProjectAuthorizationAction = 'read',
  apiKeyId?: string | null
): Promise<(project: ProjectAuthorizationFields) => Promise<boolean>> {
  const prepare = await createProjectAuthorizationContext(conn, tenant, user, apiKeyId);

  return async (project) => {
    const projectId = project.project_id;
    if (!projectId) {
      return false;
    }

    const { authorizationKernel, evaluation } = prepare(projectId, project, action);
    const decision = action === 'read'
      ? await authorizationKernel.authorizeResource(evaluation)
      : await authorizationKernel.authorizeMutation(evaluation);
    return decision.allowed;
  };
}

/**
 * What the subject's read and update rules hide on a project that is not written yet. Redactions only: this gates
 * nothing. A create decision drops read redactions, and an update decision drops the update rules' redactions when
 * the read rules deny the candidate, so each action's rules are asked directly.
 */
export async function resolveProjectCandidateRedactions(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  candidate: ProjectAuthorizationFields,
  apiKeyId?: string | null,
): Promise<string[]> {
  const requestCache = new RequestLocalAuthorizationCache();
  const tenantScope = await probeTenantAuthorizationScope(conn, tenant, requestCache);
  // Only an explicit "no resolver has a subject here" takes the fast path, as for create authorization.
  if (!tenantScope.publishedAssignments && tenantScope.resolverSubjects === false) return [];

  const prepare = await createProjectAuthorizationContext(conn, tenant, user, apiKeyId, requestCache);
  const redactedFields = new Set<string>();
  for (const action of ['read', 'update'] as const) {
    const { authorizationKernel, evaluation } = prepare(undefined, candidate, action);
    (await authorizationKernel.resolveFieldRedactions(evaluation)).forEach((field) => redactedFields.add(field));
  }
  return [...redactedFields];
}

/** Builds the authorization-relevant candidate only when a scope-bearing field changes. */
export function projectUpdateAuthorizationCandidate(
  project: ProjectAuthorizationFields,
  patch: ProjectAuthorizationFields,
): ProjectAuthorizationFields | undefined {
  const client_id = patch.client_id === undefined ? project.client_id : patch.client_id;
  const assigned_to = patch.assigned_to === undefined ? project.assigned_to : patch.assigned_to;
  if (client_id === project.client_id && assigned_to === project.assigned_to) return;
  return { project_id: project.project_id, client_id, assigned_to };
}

/** Load and authorize a tenant-scoped project for a subresource operation. */
export async function authorizeProjectRecordAccess(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
  action: 'read' | 'update',
): Promise<IProject> {
  const query = tenantDb(trx, tenant).table<IProject>('projects').where({ project_id: projectId });
  if (action === 'update') query.forUpdate();
  const project = await query.first();
  if (!project) throw new Error('Permission denied: Cannot access project');
  const authorize = await createProjectReadAuthorizer(trx, tenant, user, action);
  if (!(await authorize(project))) {
    throw new Error('Permission denied: Cannot access project');
  }
  return project;
}
