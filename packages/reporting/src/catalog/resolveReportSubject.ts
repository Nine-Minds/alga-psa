import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { isEnterprise } from '@alga-psa/core/features';
import { resolveTenantTier } from '@alga-psa/licensing';
import type { IUserWithRoles, ProductCode, TenantTier } from '@alga-psa/types';
import { resolveReportClientScope } from '../lib/reports/clientScope/reportClientScope';
import { catalogPermissions, permissionKey, type ReportAccessSubject } from './reportAccess';
import { REPORT_CATALOG } from './reportCatalog';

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
      clientScopeNarrowed: true,
    };
  }

  const permissions = catalogPermissions(REPORT_CATALOG);
  const [granted, scope, tier] = await Promise.all([
    Promise.all(
      permissions.map(async (permission) =>
        (await hasPermission(user, permission.resource, permission.action, knex))
          ? permissionKey(permission)
          : null,
      ),
    ),
    resolveReportClientScope(knex, { tenant, user }),
    // CE compiles every tier in, so only EE pays for the lookup and only EE gates on it.
    isEnterprise ? resolveTenantTier(tenant) : Promise.resolve<TenantTier>('pro'),
  ]);

  return {
    userType: user.user_type,
    product,
    tier,
    grantedPermissions: new Set(granted.filter((key): key is string => key !== null)),
    clientScopeNarrowed: scope.narrowed,
  };
}
