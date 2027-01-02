import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { isEnterprise } from '@alga-psa/core/features';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { resolveTenantTier } from '@alga-psa/licensing';
import type { IUserWithRoles, ProductCode, TenantTier } from '@alga-psa/types';
import { resolveReportClientScope } from '../lib/reports/clientScope/reportClientScope';
import { catalogPermissions, permissionKey, type ReportAccessSubject } from './reportAccess';
import { REPORT_CATALOG, reportScopeResources, type ReportScopeResource } from './reportCatalog';

/**
 * Resolve, once per request, everything `accessibleReports` needs to filter the catalog for this viewer.
 *
 * The route builds this, filters with it, and hands the surviving entries to the hub — so the list the
 * browser renders is the list the server already agreed to, and no inaccessible report id reaches the client.
 */
export async function resolveReportAccessSubject(
  user: IUserWithRoles,
  tenant: string,
  knex: Knex,
  product: ProductCode,
): Promise<ReportAccessSubject> {
  if (user.user_type !== 'internal') {
    return {
      userType: user.user_type,
      product,
      tier: 'essentials',
      grantedPermissions: new Set<string>(),
      narrowedResources: new Set<ReportScopeResource>(['client', 'billing']),
    };
  }

  const permissions = catalogPermissions(REPORT_CATALOG);
  const [granted, narrowedResources, tier] = await Promise.all([
    Promise.all(
      permissions.map(async (permission) =>
        (await hasPermission(user, permission.resource, permission.action, knex))
          ? permissionKey(permission)
          : null,
      ),
    ),
    resolveNarrowedResources(user, tenant, knex),
    // CE compiles every tier in, so only EE pays for the lookup and only EE gates on it.
    isEnterprise ? resolveTenantTier(tenant) : Promise.resolve<TenantTier>('pro'),
  ]);

  return {
    userType: user.user_type,
    product,
    tier,
    grantedPermissions: new Set(granted.filter((key): key is string => key !== null)),
    narrowedResources,
  };
}

/**
 * Asked one resource at a time, because a report is only hidden by a rule on a resource it reads: a viewer
 * limited on `billing` alone keeps the unrestricted-only reports that show no billing records.
 */
async function resolveNarrowedResources(
  user: IUserWithRoles,
  tenant: string,
  knex: Knex,
): Promise<ReadonlySet<ReportScopeResource>> {
  const requestCache = new RequestLocalAuthorizationCache();
  const narrowed = new Set<ReportScopeResource>();
  // In turn, so the tenant probe is cached before the second resource asks.
  for (const resource of new Set(REPORT_CATALOG.flatMap(reportScopeResources))) {
    const scope = await resolveReportClientScope(knex, {
      tenant,
      user,
      resources: [resource],
      requestCache,
      // Only drives `isUnrestrictedOnly` catalog visibility, where `profitability` is the sole billing entry.
      allowBillingFieldRedaction: resource === 'billing',
    });
    if (scope.narrowed) narrowed.add(resource);
  }
  return narrowed;
}
