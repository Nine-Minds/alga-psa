import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import { isMspPrincipalUserType, type IUser, type IUserWithRoles } from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  CLIENT_SCOPE_TEMPLATES,
  RequestLocalAuthorizationCache,
  clientResolvers,
  createAuthorizationKernel,
  type AuthorizationMutationDecision,
  type AuthorizationRecord,
  type AuthorizationRequestCache,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject/resolver';
import { probeTenantAuthorizationScope } from '@alga-psa/authorization/subject/tenantScope';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  authorizeTicketRecordAccess,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import {
  createProjectActionDecider,
  type ProjectAuthorizationFields,
} from '@alga-psa/authorization/projectRecordAuthorization';

export type TimeEntryMutationAction = 'create' | 'update' | 'delete' | 'approve';

export interface BuildTimeEntryAuthorizationRecordInput {
  entryId?: string | null;
  ownerUserId: string;
  workItemType?: string | null;
  workItemId?: string | null;
  /** Pre-resolved client id when the caller already has it. */
  clientId?: string | null;
  /** Skip work-item client resolution (e.g., sheet-level approval with no single work item). */
  skipWorkItemClientResolution?: boolean;
}

/**
 * Build the kernel `AuthorizationRecord` for a time entry:
 * - `ownerUserId` = the entry's owning user;
 * - `assignedUserIds` = `[ownerUserId]` so `managed` rules evaluate against the owner;
 * - `clientId` resolved through the shared `work_item` client resolver unless supplied/skipped.
 */
export async function buildTimeEntryAuthorizationRecord(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: BuildTimeEntryAuthorizationRecordInput,
): Promise<AuthorizationRecord> {
  let clientId: string | null = null;
  if (input.clientId !== undefined) {
    clientId = input.clientId;
  } else if (!input.skipWorkItemClientResolution && input.workItemType && input.workItemId) {
    clientId = await clientResolvers.resolveClient(conn, tenant, 'work_item', input.workItemType, input.workItemId);
  }

  return {
    id: input.entryId ?? null,
    ownerUserId: input.ownerUserId,
    assignedUserIds: input.ownerUserId ? [input.ownerUserId] : [],
    clientId,
  };
}

export interface AuthorizeTimeEntryMutationInput extends BuildTimeEntryAuthorizationRecordInput {
  tenant: string;
  user: SubjectUserInput & { user_id: string; user_type?: string | null };
  action: TimeEntryMutationAction;
  /** Explicit mutation kind; defaults to `'approve'` when `action === 'approve'`. */
  mutationKind?: string;
  /**
   * `approve` only: the caller proved (inside the locked lifecycle transition, see `isSoleTimeApprover`) that
   * the subject is the sole approver, so the not-self-approver rules must not deny approving their own entry.
   */
  allowSelfApproval?: boolean;
  requestCache?: AuthorizationRequestCache;
  /**
   * Optional additional managed user ids (e.g. team-manager relationships from `resolveManagedSubjectUserIds`)
   * merged with the subject's `reports_to` subordinates.
   */
  extraManagedUserIds?: readonly string[];
}

const ALLOWED_MUTATION: AuthorizationMutationDecision = Object.freeze({ allowed: true, redactedFields: [], reasons: [] });

/**
 * Shared kernel mutation authorization for time entries (`create`, `update`, `delete`, `approve` / `request-changes`).
 *
 * Preserves the zero-query fast path for unbundled tenants with no built-in resolver subjects (so unbundled tenants
 * keep existing self-approval and write behavior). When bundles or resolvers are present, resolves the key-aware
 * subject (preserving `apiKeyId`), builds the time-entry record, and invokes `kernel.authorizeMutation`.
 */
export async function authorizeTimeEntryMutation(
  conn: Knex | Knex.Transaction,
  input: AuthorizeTimeEntryMutationInput,
): Promise<AuthorizationMutationDecision> {
  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const tenantScope = await probeTenantAuthorizationScope(conn, input.tenant, requestCache);
  if (!tenantScope.publishedAssignments && tenantScope.resolverSubjects === false) {
    return ALLOWED_MUTATION;
  }

  const baseSubject = await resolveAuthorizationSubject(conn, {
    tenant: input.tenant,
    user: input.user,
    requestCache,
  });
  const subject = input.extraManagedUserIds?.length
    ? {
        ...baseSubject,
        managedUserIds: Array.from(new Set([...(baseSubject.managedUserIds ?? []), ...input.extraManagedUserIds])),
      }
    : baseSubject;

  const record = await buildTimeEntryAuthorizationRecord(conn, input.tenant, input);
  const mutationKind = input.mutationKind ?? (input.action === 'approve' ? 'approve' : undefined);

  // Client-less work item kinds (ad_hoc, non_billable_category) have no owning client; for the actor's own
  // entries, client templates stay neutral (matching `createTimeEntryRelationshipSqlAdapter`) while closed
  // baselines and non-client templates (e.g. `managed`, `own`, `not_self_approver`) still apply.
  const isOwnClientlessKind =
    !input.skipWorkItemClientResolution &&
    input.ownerUserId === subject.userId &&
    (!input.workItemType || !clientResolvers.has('work_item', input.workItemType));

  const evaluation = {
    subject,
    resource: {
      type: 'time_entry',
      action: input.action,
      ...(input.entryId ? { id: input.entryId } : {}),
    },
    record,
    ...(mutationKind
      ? { mutation: { kind: mutationKind, record, ...(input.allowSelfApproval === true ? { allowSelfApproval: true } : {}) } }
      : {}),
    requestCache,
    knex: conn as Knex,
  };

  const rawRules = await resolveBundleNarrowingRulesForEvaluation(conn, evaluation);
  const effectiveRules = isOwnClientlessKind
    ? rawRules.map((rule) =>
        typeof rule.templateKey === 'string' && CLIENT_SCOPE_TEMPLATES.has(rule.templateKey)
          ? { ...rule, templateKey: null }
          : rule,
      )
    : rawRules;

  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async () => effectiveRules,
    }),
    rbacEvaluator: async () => true,
  });

  return kernel.authorizeMutation(evaluation);
}

export interface TimeEntryWorkItemAccessResult {
  ticketRow?: TicketRecordRow;
  projectRow?: ProjectAuthorizationFields;
}

const CLIENTLESS_WORK_ITEM_TYPES = new Set(['ad_hoc', 'non_billable_category']);

/**
 * Shared row-level work-item destination admission (F015, F002, F006, F011).
 *
 * Run inside the write transaction for creates and for updates whose `work_item_type` or `work_item_id` changed:
 * - `ticket`: row-level read authorization via `authorizeTicketRecordAccess` (preserving `apiKeyId`).
 * - `project_task`: parent project existence + read policy via `createProjectActionDecider`.
 * - `interaction`: interaction existence + `interaction:read` kernel evaluation.
 * - other client-resolvable kinds: `work_item` resolver + `<kind>:read` kernel evaluation.
 * - client-less kinds (`ad_hoc`, `non_billable_category`): no destination record to authorize.
 */
export async function assertTimeEntryWorkItemAccess(
  trx: Knex | Knex.Transaction,
  input: {
    tenant: string;
    user: SubjectUserInput & IUser;
    workItemType: string | null | undefined;
    workItemId: string | null | undefined;
    requestCache?: AuthorizationRequestCache;
  },
): Promise<TimeEntryWorkItemAccessResult> {
  const { tenant, user, workItemType, workItemId } = input;
  if (!workItemType || CLIENTLESS_WORK_ITEM_TYPES.has(workItemType)) {
    return {};
  }

  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const tenantScope = await probeTenantAuthorizationScope(trx, tenant, requestCache);
  const needsPolicyCheck =
    tenantScope.publishedAssignments ||
    tenantScope.resolverSubjects !== false ||
    !isMspPrincipalUserType(user.user_type);

  const db = tenantDb(trx, tenant);

  if (workItemType === 'ticket') {
    if (!workItemId) {
      throw new Error('Permission denied: Cannot access ticket');
    }
    const ticketRow = (await db
      .table('tickets')
      .where({ ticket_id: workItemId })
      .first(
        'ticket_id',
        'assigned_to',
        'entered_by',
        'client_id',
        'board_id',
        'assigned_team_id',
        'contact_name_id',
        'billing_profile_id',
        'attributes',
      )) as TicketRecordRow | undefined;
    if (!ticketRow) {
      throw new Error('Ticket not found');
    }
    if (needsPolicyCheck) {
      await authorizeTicketRecordAccess({
        trx,
        tenant,
        user: user as IUserWithRoles,
        ticketId: workItemId,
        action: 'read',
        ticketRow,
      });
    }
    return { ticketRow };
  }

  if (workItemType === 'project_task') {
    if (!workItemId) {
      throw new Error('Permission denied: Cannot access project task');
    }
    const query = db.table('project_tasks').where({ 'project_tasks.task_id': workItemId });
    db.tenantJoin(query, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
    db.tenantJoin(query, 'projects', 'project_phases.project_id', 'projects.project_id');
    const projectRow = (await query.first(
      'projects.project_id',
      'projects.client_id',
      'projects.assigned_to',
    )) as ProjectAuthorizationFields | undefined;
    if (!projectRow?.project_id) {
      throw new Error('Project task not found');
    }
    if (needsPolicyCheck) {
      const decide = await createProjectActionDecider(trx, tenant, user, 'read');
      const decision = await decide(projectRow);
      if (!decision.allowed) {
        throw new Error('Permission denied: Cannot access project task');
      }
    }
    return { projectRow };
  }

  if (workItemType === 'interaction') {
    if (!workItemId) {
      throw new Error('Permission denied: Cannot access interaction');
    }
    const row = (await db
      .table('interactions')
      .where({ interaction_id: workItemId })
      .first('interaction_id', 'client_id', 'user_id')) as
      | { interaction_id: string; client_id: string | null; user_id: string | null }
      | undefined;
    if (!row) {
      throw new Error('Interaction not found');
    }
    if (needsPolicyCheck) {
      const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
      const evaluation = {
        subject,
        resource: { type: 'interaction', action: 'read', id: workItemId },
        record: {
          id: row.interaction_id,
          clientId: row.client_id ?? null,
          ownerUserId: row.user_id ?? null,
          assignedUserIds: row.user_id ? [row.user_id] : [],
        },
        requestCache,
        knex: trx as Knex,
      };
      const rules = await resolveBundleNarrowingRulesForEvaluation(trx, evaluation);
      const kernel = createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider(),
        bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => rules }),
        rbacEvaluator: async () => true,
      });
      const decision = await kernel.authorizeResource(evaluation);
      if (!decision.allowed) {
        throw new Error('Permission denied: Cannot access interaction');
      }
    }
    return {};
  }

  if (clientResolvers.has('work_item', workItemType)) {
    if (!workItemId) {
      throw new Error(`Permission denied: Cannot access ${workItemType}`);
    }
    const clientId = await clientResolvers.resolveClient(trx, tenant, 'work_item', workItemType, workItemId);
    if (needsPolicyCheck) {
      const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
      const evaluation = {
        subject,
        resource: { type: workItemType, action: 'read', id: workItemId },
        record: { id: workItemId, clientId },
        requestCache,
        knex: trx as Knex,
      };
      const rules = await resolveBundleNarrowingRulesForEvaluation(trx, evaluation);
      const kernel = createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider(),
        bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => rules }),
        rbacEvaluator: async () => true,
      });
      const decision = await kernel.authorizeResource(evaluation);
      if (!decision.allowed) {
        throw new Error(`Permission denied: Cannot access ${workItemType}`);
      }
    }
  }

  return {};
}

/**
 * Whether the acting user has `ticket:update` authority (both coarse RBAC and per-record policy) to run automatic
 * staffing side effects (`ticket_resources` / `tickets.assigned_to`) when logging time on a ticket.
 * Read-only callers record the time entry without altering ticket staffing.
 */
export async function canStaffTicketOnTimeEntry(
  trx: Knex | Knex.Transaction,
  input: {
    tenant: string;
    user: SubjectUserInput & IUser;
    ticketId: string;
    ticketRow?: TicketRecordRow;
    requestCache?: AuthorizationRequestCache;
  },
): Promise<boolean> {
  const canUpdateRbac = await hasPermission({ ...input.user, tenant: input.tenant }, 'ticket', 'update', trx);
  if (!canUpdateRbac) return false;

  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const tenantScope = await probeTenantAuthorizationScope(trx, input.tenant, requestCache);
  const needsPolicyCheck =
    tenantScope.publishedAssignments ||
    tenantScope.resolverSubjects !== false ||
    !isMspPrincipalUserType(input.user.user_type);

  if (!needsPolicyCheck) return true;

  try {
    await authorizeTicketRecordAccess({
      trx,
      tenant: input.tenant,
      user: input.user as IUserWithRoles,
      ticketId: input.ticketId,
      action: 'update',
      ticketRow: input.ticketRow,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the acting user has `project:update` authority (both coarse RBAC and parent-project update policy) to run
 * automatic staffing side effects (`task_resources` / `project_tasks.assigned_to`) when logging time on a task.
 */
export async function canStaffProjectTaskOnTimeEntry(
  trx: Knex | Knex.Transaction,
  input: {
    tenant: string;
    user: SubjectUserInput & IUser;
    projectRow?: ProjectAuthorizationFields;
    requestCache?: AuthorizationRequestCache;
  },
): Promise<boolean> {
  const canUpdateRbac = await hasPermission({ ...input.user, tenant: input.tenant }, 'project', 'update', trx);
  if (!canUpdateRbac) return false;

  if (!input.projectRow?.project_id) return false;

  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  const tenantScope = await probeTenantAuthorizationScope(trx, input.tenant, requestCache);
  const needsPolicyCheck =
    tenantScope.publishedAssignments ||
    tenantScope.resolverSubjects !== false ||
    !isMspPrincipalUserType(input.user.user_type);

  if (!needsPolicyCheck) return true;

  try {
    const decide = await createProjectActionDecider(trx, input.tenant, input.user, 'update');
    return (await decide(input.projectRow)).allowed;
  } catch {
    return false;
  }
}
