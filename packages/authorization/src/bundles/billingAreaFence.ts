import type { Knex } from 'knex';
import type { AuthorizationRequestCache } from '../kernel/contracts';
import type { BundleNarrowingRule } from '../kernel/providers/bundleProvider';
import { matchRulesForAction } from '../kernel/actionAliases';
import { probeTenantAuthorizationScope } from '../subject/tenantScope';
import { BILLING_AREAS_CONSTRAINT_KEY } from './catalog';
import { loadBillingAreaRulesForUser } from './service';

export { loadBillingAreaRulesForUser };

export interface BillingAreaPermissionOptions {
  /**
   * The billing sections a `billing` permission check guards. Checks that name no area keep their RBAC result
   * unless a `billing_areas` rule applies to the subject and action, in which case they are denied.
   */
  billingAreas?: readonly string[];
  /**
   * The caller's authorization request cache. The fence answers from the tenant-scope probe held there (running
   * and caching it when absent, for the caller's later evaluations to reuse): a tenant without a published bundle
   * assignment has no `billing_areas` rule, so the fence then reads no rules.
   */
  requestCache?: AuthorizationRequestCache;
}

/**
 * The subject's published `billing_areas` rules. Without `requestCache`, one round trip. With it, the request's
 * tenant-scope probe decides first, so a tenant without published bundle assignments costs no rule read.
 */
export async function loadBillingAreaFenceRules(
  knex: Knex | Knex.Transaction,
  subject: { tenant: string; userId: string },
  requestCache?: AuthorizationRequestCache
): Promise<BundleNarrowingRule[]> {
  if (requestCache) {
    const tenantScope = await probeTenantAuthorizationScope(knex, subject.tenant, requestCache);
    if (!tenantScope.publishedAssignments) return [];
  }
  return loadBillingAreaRulesForUser(knex, subject);
}

function fenceRulesForAction(rules: readonly BundleNarrowingRule[], action: string): BundleNarrowingRule[] {
  // Filter to fence rules before alias matching: an exact non-fence rule must not hide a fence rule reached by alias.
  const fenceRules = rules.filter(
    (rule) => rule.resource === 'billing' && rule.constraintKey === BILLING_AREAS_CONSTRAINT_KEY
  );
  return matchRulesForAction(fenceRules, 'billing', action);
}

/**
 * The billing areas the subject keeps for `action`, or null when no `billing_areas` rule applies and the RBAC
 * result stands. Matching rules intersect, like every other bundle narrowing: each one must admit the area.
 */
export function permittedBillingAreasForAction(
  rules: readonly BundleNarrowingRule[],
  action: string
): string[] | null {
  const matched = fenceRulesForAction(rules, action);
  if (matched.length === 0) return null;

  let permitted = new Set(matched[0].billingAreas ?? []);
  for (const rule of matched.slice(1)) {
    const areas = new Set(rule.billingAreas ?? []);
    permitted = new Set([...permitted].filter((area) => areas.has(area)));
  }
  return [...permitted];
}

/** Whether a granted billing permission survives the subject's `billing_areas` rules for a check guarding `siteAreas`. */
export function isBillingActionAllowedForAreas(
  rules: readonly BundleNarrowingRule[],
  action: string,
  siteAreas: readonly string[] | undefined
): boolean {
  const permitted = permittedBillingAreasForAction(rules, action);
  if (permitted === null) return true;
  if (!siteAreas || siteAreas.length === 0) return false;
  return siteAreas.some((area) => permitted.includes(area));
}

/** Loads the user's published `billing_areas` rules and applies them to one granted billing permission check. */
export async function billingAreaFenceAllows(
  knex: Knex | Knex.Transaction,
  subject: { tenant: string; userId: string },
  action: string,
  siteAreas: readonly string[] | undefined,
  requestCache?: AuthorizationRequestCache
): Promise<boolean> {
  const rules = await loadBillingAreaFenceRules(knex, subject, requestCache);
  return isBillingActionAllowedForAreas(rules, action, siteAreas);
}
