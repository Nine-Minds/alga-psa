import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb, User } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  isSelfApprovalBlocked,
  type AuthorizationEvaluationInput,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import { buildTimeEntryAuthorizationRecord } from './timeEntryAuthorization';
import { ApproveSubjectDeniedError, SelfApprovalDeniedError } from './selfApprovalDeniedError';

export type DelegationScope = 'self' | 'tenant-wide' | 'manager';

async function resolveBundleRulesOrThrow(
  db: Knex | Knex.Transaction,
  input: AuthorizationEvaluationInput,
  permissionDeniedMessage: string
) {
  try {
    return await resolveBundleNarrowingRulesForEvaluation(db, input);
  } catch (error) {
    console.error('Failed to resolve time delegation bundle rules', error);
    throw new Error(permissionDeniedMessage);
  }
}

export async function isManagerOfSubject(
  db: Knex | Knex.Transaction,
  tenant: string,
  actorUserId: string,
  subjectUserId: string
): Promise<boolean> {
  const scopedDb = tenantDb(db, tenant);
  const query = scopedDb.table('teams')
    .where({
      'teams.manager_id': actorUserId,
      'team_members.user_id': subjectUserId
    })
    .first('teams.team_id');
  scopedDb.tenantJoin(query, 'team_members', 'teams.team_id', 'team_members.team_id');
  const row = await query;

  return !!row;
}

export async function resolveManagedSubjectUserIds(
  db: Knex | Knex.Transaction,
  tenant: string,
  actor: IUser
): Promise<string[]> {
  const scopedDb = tenantDb(db, tenant);
  const teamRows = await scopedDb.table('teams')
    .where({
      'teams.manager_id': actor.user_id,
    })
    .modify((query) => {
      scopedDb.tenantJoin(query, 'team_members', 'teams.team_id', 'team_members.team_id');
    })
    .select<{ user_id: string }[]>('team_members.user_id');

  const managedIds = new Set(teamRows.map((row) => row.user_id));

  const reportsToUserIds = await User.getReportsToSubordinateIds(db, actor.user_id, tenant);
  for (const userId of reportsToUserIds) {
    managedIds.add(userId);
  }

  return Array.from(managedIds);
}

export async function assertCanActOnBehalf(
  actor: IUser & SubjectUserInput,
  tenant: string,
  subjectUserId: string,
  db: Knex | Knex.Transaction
): Promise<DelegationScope> {
  // Delegation policy:
  // - self: always allowed
  // - otherwise: require `timesheet:approve` AND (`timesheet:read_all` OR manager-of-subject)
  if (actor.user_id === subjectUserId) {
    return 'self';
  }

  const canApprove =
    (await hasPermission(actor, 'time_sheet', 'approve', db)) ||
    (await hasPermission(actor, 'time_sheet', 'manage', db));
  if (!canApprove) {
    throw new Error('Permission denied: Cannot access other users time sheets');
  }

  const canReadAll = await hasPermission(actor, 'time_sheet', 'read_all', db);
  const managedUserIds = canReadAll ? [] : await resolveManagedSubjectUserIds(db, tenant, actor);
  const apiKeyId = actor.apiKeyId ?? actor.api_key_id ?? undefined;
  // LEVERAGE: pattern authorization-subject-resolution — delegated time entry hand-builds a subject with no roles or teams; the shared resolver (packages/authorization/src/subject) already builds this subject, and S2 left this site to its own slice.
  const authorizationSubject: AuthorizationSubject = {
    tenant,
    userId: actor.user_id,
    userType: actor.user_type,
    clientId: actor.clientId ?? null,
    roleIds: [],
    teamIds: [],
    managedUserIds,
    portfolioClientIds: actor.clientId ? [actor.clientId] : [],
    ...(apiKeyId ? { apiKeyId } : {}),
  };

  let resolvedManagedForBundles = false;
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules: canReadAll ? [] : [{ template: 'managed' }],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => {
        const rules = await resolveBundleRulesOrThrow(db, input, 'Permission denied: Cannot access other users time sheets');
        // Bundle rules (e.g. Time Manager's `managed` template) evaluate against `subject.managedUserIds`
        // even when coarse RBAC grants `time_sheet:read_all`. Load them lazily only when bundle rules exist
        // so unbundled `read_all` callers still avoid querying team membership.
        if (canReadAll && rules.length > 0 && !resolvedManagedForBundles) {
          resolvedManagedForBundles = true;
          const loaded = await resolveManagedSubjectUserIds(db, tenant, actor);
          authorizationSubject.managedUserIds = loaded;
          if (input.subject && input.subject !== authorizationSubject) {
            input.subject.managedUserIds = loaded;
          }
        }
        return rules;
      },
    }),
    rbacEvaluator: async () => true,
  });

  const record = await buildTimeEntryAuthorizationRecord(db, tenant, {
    entryId: subjectUserId,
    ownerUserId: subjectUserId,
    skipWorkItemClientResolution: true,
  });

  const decision = await authorizationKernel.authorizeResource({
    subject: authorizationSubject,
    resource: {
      type: 'time_entry',
      action: 'read',
      id: subjectUserId,
    },
    record,
    requestCache: new RequestLocalAuthorizationCache(),
    knex: db,
  });

  if (decision.allowed) {
    if (canReadAll) {
      return 'tenant-wide';
    }
    if (authorizationSubject.managedUserIds?.includes(subjectUserId)) {
      return 'manager';
    }
    return 'manager';
  }

  throw new Error('Permission denied: Cannot access other users time sheets');
}

export async function assertCanApproveSubject(
  actor: IUser & SubjectUserInput,
  tenant: string,
  subjectUserId: string,
  db: Knex | Knex.Transaction,
  options: { allowSelfApproval?: boolean } = {}
): Promise<DelegationScope> {
  const scope = await assertCanActOnBehalf(actor, tenant, subjectUserId, db);
  const managedUserIds = await resolveManagedSubjectUserIds(db, tenant, actor);
  const apiKeyId = actor.apiKeyId ?? actor.api_key_id ?? undefined;

  const subject: AuthorizationSubject = {
    tenant,
    userId: actor.user_id,
    userType: actor.user_type,
    clientId: actor.clientId ?? null,
    roleIds: [],
    teamIds: [],
    managedUserIds,
    portfolioClientIds: actor.clientId ? [actor.clientId] : [],
    ...(apiKeyId ? { apiKeyId } : {}),
  };

  const approvalKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      mutationGuards: [
        (input: AuthorizationEvaluationInput) => {
          // Self-approval is blocked unless the caller proved, inside the locked transition, that the
          // subject is the sole approver (`allowSelfApproval`, see soleTimeApprover.ts).
          if (isSelfApprovalBlocked(input)) {
            return {
              allowed: false,
              reasons: [
                {
                  stage: 'mutation' as const,
                  sourceType: 'builtin' as const,
                  code: 'scheduling_not_self_approver_denied',
                  message: 'Approvers cannot approve their own time submissions.',
                },
              ],
            };
          }

          return {
            allowed: true,
            reasons: [],
          };
        },
      ],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) =>
        resolveBundleRulesOrThrow(db, input, 'Permission denied: Cannot approve time submissions'),
    }),
    rbacEvaluator: async () => true,
  });

  const record = await buildTimeEntryAuthorizationRecord(db, tenant, {
    entryId: subjectUserId,
    ownerUserId: subjectUserId,
    skipWorkItemClientResolution: true,
  });

  const approvalDecision = await approvalKernel.authorizeMutation({
    subject,
    resource: {
      type: 'time_entry',
      action: 'approve',
      id: subjectUserId,
    },
    record,
    mutation: {
      kind: 'approve',
      record,
      ...(options.allowSelfApproval === true ? { allowSelfApproval: true } : {}),
    },
    requestCache: new RequestLocalAuthorizationCache(),
    knex: db,
  });

  if (!approvalDecision.allowed) {
    if (subjectUserId === actor.user_id) throw new SelfApprovalDeniedError();
    throw new ApproveSubjectDeniedError(approvalDecision.reasons?.find((reason) => reason.message)?.message);
  }

  return scope;
}
