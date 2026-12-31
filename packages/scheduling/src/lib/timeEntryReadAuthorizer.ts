import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveManagedSubjectUserIds } from '../actions/timeEntryDelegationAuth';

export type TimeEntryReadAuthorizer = (
  entry: { entry_id: string; user_id: string },
) => Promise<{ allowed: boolean; redactedFields: string[] }>;

/**
 * Which individual entries on a ticket this reader may see: their own, those of people they manage,
 * and whatever the bundle rules leave of them. Shared by every surface that shows a ticket's entries.
 */
export async function createTimeEntryReadAuthorizer(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
): Promise<TimeEntryReadAuthorizer> {
  const managedUserIds = await resolveManagedSubjectUserIds(db, tenant, user);

  // LEVERAGE: pattern authorization-subject-resolution — time-entry ticket reads hand-build a subject with no roles or teams; the shared resolver (packages/authorization/src/subject) already builds this subject, and S2 left this site to its own slice.
  const subject: AuthorizationSubject = {
    tenant,
    userId: user.user_id,
    userType: user.user_type,
    clientId: user.clientId ?? null,
    roleIds: [],
    teamIds: [],
    managedUserIds,
    portfolioClientIds: user.clientId ? [user.clientId] : [],
  };

  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules: [{ template: 'own_or_managed' }],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => resolveBundleNarrowingRulesForEvaluation(db, input),
    }),
    rbacEvaluator: async () => true,
  });

  const requestCache = new RequestLocalAuthorizationCache();

  return async (entry) => entry.user_id === user.user_id
    ? { allowed: true, redactedFields: [] }
    : kernel.authorizeResource({
        subject,
        resource: { type: 'time_entry', action: 'read' },
        record: {
          id: entry.entry_id,
          ownerUserId: entry.user_id,
          assignedUserIds: [entry.user_id],
        },
        requestCache,
        knex: db,
      });
}
