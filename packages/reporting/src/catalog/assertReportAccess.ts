import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { isEnterprise } from '@alga-psa/core/features';
import { resolveTenantTier } from '@alga-psa/licensing';
import {
  resolveProductCode,
  tierAtLeast,
  type IUserWithRoles,
  type ProductCode,
  type TenantTier,
} from '@alga-psa/types';
import { loadProductPrincipal } from '@shared/services/productPrincipal';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from '../actions/report-actions/reportingActionErrors';
import { resolveReportClientScope } from '../lib/reports/clientScope/reportClientScope';
import { ClientScopeRefusedError } from '../lib/reports/clientScope/refusal';
import { findReport, isUnrestrictedOnly, type ReportCatalogEntry, type ReportId } from './reportCatalog';

/**
 * The server side of the catalog: the same definition the hub filters by, enforced where it counts.
 *
 * Every report data action calls this before it reads a row, and the `/msp/reports/<id>` route calls it
 * before it renders, so "hidden" and "inaccessible" are the same fact rather than two that can drift apart.
 * The refusals it throws are the shapes `reportingActionErrorFrom` already knows how to turn into catalogued,
 * localised action errors.
 */

/** A permission-denied throw in the shape the reporting error mapper turns into a permission error. */
function denied(reason: string): Error {
  return new Error(`Permission denied: ${reason}`);
}

async function resolveProduct(tenant: string, userId: string): Promise<ProductCode | null> {
  try {
    const { rawProductCode } = await loadProductPrincipal({ tenantId: tenant, userId });
    return resolveProductCode(rawProductCode).productCode;
  } catch {
    // A product lookup that cannot answer must not silently widen access.
    return null;
  }
}

export interface AssertReportAccessOptions {
  /** Skip the product probe when the caller has already resolved it (the route has). */
  product?: ProductCode;
  /** Skip the tier probe when the caller has already resolved it. */
  tier?: TenantTier;
}

/**
 * Refuse unless `user` may run `reportId`, in this order: internal-only, product, tier, every required
 * permission, and — for a report that cannot be limited to a set of clients — an unnarrowed subject.
 *
 * Returns the catalog entry so callers can read `clientScope` / `employeeScope` without a second lookup.
 */
export async function assertReportAccess(
  user: IUserWithRoles,
  tenant: string,
  reportId: ReportId,
  knex: Knex,
  options: AssertReportAccessOptions = {},
): Promise<ReportCatalogEntry> {
  const entry = findReport(reportId);
  // An unknown id is refused exactly like a forbidden one, so probing ids tells a caller nothing.
  if (!entry) throw denied(`unknown report ${reportId}`);

  if (user.user_type !== 'internal') {
    throw denied('reports are for internal users only');
  }

  const product = options.product ?? (await resolveProduct(tenant, user.user_id));
  if (!product || !entry.products.includes(product)) {
    throw denied(`${entry.id} is not available for this product`);
  }

  // CE compiles every tier in, so only EE gates on it — matching assertTenantTierAccess.
  if (isEnterprise) {
    const tier = options.tier ?? (await resolveTenantTier(tenant));
    if (!tierAtLeast(tier, entry.minimumTier)) {
      throw denied(`${entry.id} requires the ${entry.minimumTier} plan or higher`);
    }
  }

  for (const permission of entry.requiredPermissions) {
    if (!(await hasPermission(user, permission.resource, permission.action, knex))) {
      throw denied(`Cannot read ${permission.resource}`);
    }
  }

  if (isUnrestrictedOnly(entry)) {
    const scope = await resolveReportClientScope(knex, { tenant, user });
    if (scope.narrowed) {
      throw new ClientScopeRefusedError({
        code: entry.clientScope.reason,
        reportId: entry.id,
        reason:
          entry.clientScope.reason === 'unnarrowable_report'
            ? 'it totals the ledgers of every client together and has no per-row client limit'
            : 'it reads data that is not attributable to a client',
      });
    }
  }

  return entry;
}

/**
 * The same gate, as a returned error rather than a throw.
 *
 * For the report actions that answer with an error shape instead of throwing (the billing, opportunity and
 * inventory ones): `null` means go ahead, anything else is the catalogued, localised refusal to return.
 */
export async function reportAccessRefusal(
  user: IUserWithRoles,
  tenant: string,
  reportId: ReportId,
  knex: Knex,
  options: AssertReportAccessOptions = {},
): Promise<ReportingActionError | null> {
  try {
    await assertReportAccess(user, tenant, reportId, knex, options);
    return null;
  } catch (error) {
    const mapped = reportingActionErrorFrom(error);
    if (mapped) return mapped;
    throw error;
  }
}

/**
 * Whether the caller may see the whole roster on a `roster-or-self` report.
 *
 * Without `time_sheet:read_all` — the permission timesheet approval reads — the report is narrowed to the
 * caller's own rows and the payload says so, rather than quietly showing them everyone's hours.
 */
export async function resolveRosterScope(
  user: IUserWithRoles,
  knex: Knex,
): Promise<{ selfOnly: boolean; userId: string }> {
  const canReadAll = await hasPermission(user, 'time_sheet', 'read_all', knex);
  return { selfOnly: !canReadAll, userId: user.user_id };
}
