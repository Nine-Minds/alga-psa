import type { Knex } from 'knex';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { RequestLocalAuthorizationCache, matchRulesForAction, type AuthorizationRequestCache } from './kernel';
import { resolveAppliedBuiltinResolvers } from './kernel/builtinRuleResolvers';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import type { SubjectUserInput } from './subject/assemble';
import { areProjectExternalLinksReadable } from './recordProjectionDescriptors';

/**
 * Whether search may match and show the external ids of projects and tasks for this reader. Same rule as reading
 * the links: MSP principals only, no built-in resolver governing them, and no policy that hides link values.
 */
export async function canSearchProjectLinks(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput & { user_type?: string | null },
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
): Promise<boolean> {
  if (!isMspPrincipalUserType(user.user_type)) return false;
  // Without a published policy or a governed subject in the tenant there is nothing that could hide a link.
  const scope = await probeTenantAuthorizationScope(conn, tenant, requestCache);
  if (!scope.publishedAssignments && !scope.resolverSubjects) return true;

  const subject = await resolveAuthorizationSubject(conn, { tenant, user, requestCache });
  const evaluation = { subject, resource: { type: 'project', action: 'read' }, requestCache, knex: conn };
  if (resolveAppliedBuiltinResolvers(evaluation).length > 0) return false;
  const rules = await resolveBundleNarrowingRulesForEvaluation(conn, evaluation);
  return areProjectExternalLinksReadable(
    matchRulesForAction(rules, 'project', 'read').flatMap((rule) => rule.redactedFields ?? []),
  );
}
